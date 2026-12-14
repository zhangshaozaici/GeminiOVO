import {
  BLOCK_MATCH_GROUPS,
  ContractError,
  DISPLAY_FAMILY_MAP,
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  JOB_STATES as J,
  classifyReceipt,
  expectedSmeltOutputFor,
  isLogItemName,
  isOreItemName,
  matchResourceCategory,
  matchResourceCategoryLabel,
  resolveHarvestProducts,
  toCellKey,
  type ActionReceipt as ContractActionReceipt,
} from '../contracts/index.js';
import { hasUnconfirmedEvidence } from '../runner/index.js';
import {
  asNumber,
  asRecord,
  asString,
  isRecord,
  type DaemonBodyPortLike,
  type SnapshotLike,
  type UnknownRecord,
  type WorldQueryLike,
} from './types.js';

export type ObjectiveParams = UnknownRecord;

export interface BookState {
  failedClusters?: string[];
  failedDropIds?: Array<number | string>;
  blocksBrokenUsed?: number;
  blocksPlacedUsed?: number;
  inventoryBaseline?: number;
  quotaBaseline?: Record<string, number>;
  [key: string]: unknown;
}

export interface PlaybookReturnObject {
  status?: string;
  reason?: string;
  continue?: boolean;
  effects?: string;
  confirmed?: Record<string, number> | number | boolean;
  confirmedByItem?: Record<string, number>;
  obtained?: number;
  remaining?: unknown;
  unresolved?: unknown;
  failed?: unknown;
  candidates?: unknown;
  count?: unknown;
  drops?: UnknownRecord;
  harvested?: unknown;
  replanted?: unknown;
  unconfirmed?: unknown;
  decision?: unknown;
  readiness?: unknown;
  deficits?: unknown;
  blocker?: unknown;
  needs?: unknown;
  avoidHeading?: unknown;
  workHeading?: unknown;
  minToolTier?: unknown;
  minDurability?: unknown;
  needed_tool?: unknown;
  toolItem?: unknown;
  tool?: unknown;
  requiresDiamond?: unknown;
  missing_materials?: unknown;
  cross_dimension?: unknown;
  requires_dimension_travel?: unknown;
  exitKey?: unknown;
  checkpoint?: UnknownRecord;
  bookState?: unknown;
  escalation?: unknown;
  stall?: unknown;
  [key: string]: unknown;
}

export interface SegmentResultView {
  state?: string;
  error?: unknown;
  effects?: string;
  progress?: {
    confirmed?: unknown;
    remaining?: unknown;
    first_blocker?: unknown;
    unconfirmed?: unknown;
    recovered_blocked?: unknown;
    diagnostic_reasons?: unknown;
    [key: string]: unknown;
  } | null;
  [key: string]: unknown;
}

export interface MissionCheckpointView {
  book?: string;
  confirmed?: Record<string, number>;
  remaining?: unknown;
  attempts?: number;
}

export interface StallFingerprint {
  targetKey: string;
  inventorySig: string;
  worldRevBucket: number;
}

export interface StallFingerprintInput {
  playbook?: string | null;
  params?: ObjectiveParams | null;
  snapshot?: SnapshotLike | UnknownRecord | null;
  worldRev?: number | null;
}

export interface SegmentLoopSignatureInput {
  playbook?: string | null;
  params?: ObjectiveParams | null;
  snapshot?: SnapshotLike | UnknownRecord | null;
  worldRev?: number | null;
  retObj?: PlaybookReturnObject | UnknownRecord | null;
  bookState?: BookState | null;
}

export interface ObjectiveRequirements {
  totalCount: number | null;
  byItem: Map<string, number> | null;
}

export interface MissionStockGoal {
  byItem?: Record<string, number>;
  total?: number | null;
  absolute: boolean;
  transferMode?: string;
}

export interface MissionSpentEdits {
  broken: number;
  placed: number;
  [key: string]: number;
}

export interface MissionObjectiveState {
  inventoryBaseline?: Record<string, number>;
  remainingByItem?: Record<string, number>;
  remaining?: number;
  transferred?: Record<string, number>;
  spentEdits?: MissionSpentEdits;
  unresolvedDispatch?: boolean;
  [key: string]: unknown;
}

export interface MissionBodyLike {
  epoch?: number;
  worldQuery?: WorldQueryLike | (() => WorldQueryLike | null | undefined) | null;
  snapshot?: () => SnapshotLike | null | undefined;
  toolSnapshot?: () => UnknownRecord | null | undefined;
  slotSnapshot?: (opts?: UnknownRecord) => unknown;
  inspectWindow?: () => unknown;
  dimension?: () => string | null | undefined;
  worldDimension?: string | null;
}

export type MissionBodyInput = MissionBodyLike | DaemonBodyPortLike | null | undefined;

export interface CompletionEvidenceInput {
  retObj?: PlaybookReturnObject | UnknownRecord | null;
  segRes?: SegmentResultView | null;
  checkpoint?: MissionCheckpointView | null;
  objectivePlaybook?: string | null;
  objectiveParams?: ObjectiveParams | null;
  isRecovery?: boolean;
}

export function toClassifiableReceipt(v: unknown): ContractActionReceipt | null {
  const r = asRecord(v);
  if (!r) return null;
  return {
    ...(typeof r.status === 'string' ? { status: r.status } : {}),
    ...(typeof r.effects === 'string' ? { effects: r.effects } : {}),
    ...(typeof r.dispatch === 'string' ? { dispatch: r.dispatch } : {}),
    ...(typeof r.reason === 'string' ? { reason: r.reason } : {}),
    ...(typeof r.confirmed === 'boolean' ? { confirmed: r.confirmed } : {}),
    ...(typeof r.rejected === 'boolean' ? { rejected: r.rejected } : {}),
    ...(typeof r.cursorUnknown === 'boolean' ? { cursorUnknown: r.cursorUnknown } : {}),
    ...(typeof r.fenced === 'boolean' ? { fenced: r.fenced } : {}),
    ...(Array.isArray(r.fencedCells) ? { fencedCells: r.fencedCells } : {}),
    ...(typeof r.wholeCallNotSent === 'boolean' ? { wholeCallNotSent: r.wholeCallNotSent } : {}),
    ...(r.unconfirmed !== undefined ? { unconfirmed: r.unconfirmed } : {}),
    ...(typeof r.unconfirmed_count === 'number' ? { unconfirmed_count: r.unconfirmed_count } : {}),
    ...(typeof r.unconfirmed_min_count === 'number' ? { unconfirmed_min_count: r.unconfirmed_min_count } : {}),
    ...(typeof r.hasPendingMutation === 'boolean' ? { hasPendingMutation: r.hasPendingMutation } : {}),
    ...(r.pendingWrite !== undefined ? { pendingWrite: r.pendingWrite } : {}),
  };
}

function hasNonEmptyLength(v: unknown): boolean {
  if (Array.isArray(v) || typeof v === 'string') return v.length > 0;
  if (v && typeof v === 'object' && 'length' in v) {
    const len = (v as { length?: unknown }).length;
    return typeof len === 'number' && len > 0;
  }
  return false;
}

const BENIGN_COMPLETION_REASONS = new Set(['already_satisfied', 'no_crops_found', 'completed', 'ok']);

export function cloneJsonSafe<T = unknown>(value: T): T {
  if (value === undefined) return undefined as T;
  if (value === null || typeof value !== 'object') return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

export function clipStr(str: unknown, maxLen: number): string {
  if (typeof str !== 'string') return '';
  if (str.length <= maxLen) return str;
  return maxLen <= 3 ? str.slice(0, maxLen) : `${str.slice(0, maxLen - 3)}...`;
}

export function byteLen(obj: unknown): number {
  return Buffer.byteLength(JSON.stringify(obj), 'utf8');
}

const ACTION_LEDGER_KEYS = new Set(['broken', 'placed', 'opened', 'hits']);
const NON_PLACE_ACTION_LEDGER_KEYS = new Set(['broken', 'opened', 'hits']);
export const ITEM_OBJECTIVE_PLAYBOOKS = new Set(['gather', 'produce', 'transfer']);
const GENERIC_ITEM_CONFIRMED_PRECEDENCE = ['obtained', 'confirmed', 'crafted'];
export const GENERIC_ITEM_CONFIRMED_KEYS = new Set(GENERIC_ITEM_CONFIRMED_PRECEDENCE);

function stripMcPrefix(name: unknown): string {
  return typeof name === 'string' ? name.trim().replace(/^minecraft:/, '') : '';
}

export function safeWorldRev(body: MissionBodyInput, snapshot?: SnapshotLike | UnknownRecord | null): number {
  try {
    const wqRaw = typeof body?.worldQuery === 'function' ? body.worldQuery() : body?.worldQuery;
    const wq = asRecord(wqRaw);
    if (wq && typeof wq.sectionRev === 'number' && Number.isFinite(wq.sectionRev)) return wq.sectionRev;
  } catch { /* ignore: worldQuery unavailable on disconnected body; fall back to snapshot */ }
  const snap = asRecord(snapshot);
  if (snap && typeof snap.sectionRev === 'number' && Number.isFinite(snap.sectionRev)) return snap.sectionRev;
  return 0;
}

export function computeWorldRevBucket(worldRev: unknown): number {
  const rev = typeof worldRev === 'number' && Number.isFinite(worldRev) ? worldRev : 0;
  return Math.floor(Math.max(0, rev) / 4);
}

export function buildInventorySignature(snapshot: SnapshotLike | UnknownRecord | null | undefined): string {
  const inv = asRecord(snapshot)?.inventory;
  if (!inv) return '';
  const counts = new Map<string, number>();
  if (Array.isArray(inv)) {
    for (const rawSlot of inv) {
      const s = asRecord(rawSlot);
      if (!s) continue;
      const name = stripMcPrefix(s.name ?? s.item ?? '');
      const count = typeof s.count === 'number' && Number.isFinite(s.count) && s.count > 0 ? Math.floor(s.count) : 0;
      if (name && count > 0) counts.set(name, (counts.get(name) ?? 0) + count);
    }
  } else if (isRecord(inv)) {
    for (const [k, v] of Object.entries(inv)) {
      const name = stripMcPrefix(k);
      if (name && typeof v === 'number' && Number.isFinite(v) && v > 0) {
        counts.set(name, (counts.get(name) ?? 0) + Math.floor(v));
      }
    }
  }
  return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `${k}:${v}`).join(',');
}

export function buildStallFingerprint({ playbook, params, snapshot, worldRev }: StallFingerprintInput = {}): StallFingerprint {
  const targetKey = JSON.stringify({
    playbook: playbook ?? null,
    item: params?.item ?? null,
    items: params?.items ?? null,
    block: params?.block ?? null,
    blocks: params?.blocks ?? null,
    to: params?.to ?? null,
    near: params?.near ?? null,
    anchor: params?.anchor ?? null,
    entityId: params?.entityId ?? null,
    mode: params?.mode ?? null,
    blueprintId: params?.blueprintId ?? null,
    intent: params?.intent ?? null,
  });
  const inventorySig = buildInventorySignature(snapshot);
  const worldRevBucket = computeWorldRevBucket(worldRev);
  return { targetKey, inventorySig, worldRevBucket };
}

export function buildSegmentLoopSignature({ playbook, params, snapshot, worldRev, retObj, bookState }: SegmentLoopSignatureInput = {}): string {
  const poseKey = toCellKey(asRecord(snapshot)?.pos) ?? 'no_pose';
  const retRec = asRecord(retObj);
  const retCp = asRecord(retRec?.checkpoint);
  const exitKey = String(retCp?.exitKey ?? retRec?.exitKey ?? '');
  const targetKey = JSON.stringify({
    playbook,
    item: params?.item ?? null,
    items: params?.items ?? null,
    block: params?.block ?? null,
    blocks: params?.blocks ?? null,
    to: params?.to ?? null,
    near: params?.near ?? null,
    returnTo: params?.returnTo ?? null,
    anchor: params?.anchor ?? null,
    entityId: params?.entityId ?? null,
    mode: params?.mode ?? null,
    blueprintId: params?.blueprintId ?? null,
    cells: params?.cells ?? null,
    failedClusters: Array.isArray(bookState?.failedClusters) ? bookState.failedClusters : null,
  });
  return JSON.stringify([poseKey, exitKey, targetKey, worldRev ?? 0]);
}

function extractObjectiveTargets(objectivePlaybook: string, objectiveParams: ObjectiveParams | null | undefined): { hasTargets: boolean; targets: string[] } {
  const targets: string[] = [];
  const addTarget = (raw: unknown) => {
    const clean = stripMcPrefix(raw);
    if (clean) targets.push(clean);
  };
  if (objectivePlaybook === 'gather') {
    addTarget(objectiveParams?.item);
    if (Array.isArray(objectiveParams?.items)) objectiveParams.items.forEach(addTarget);
    // Source blocks restrict where to work, not what can satisfy an item objective.
    if (targets.length === 0) {
      addTarget(objectiveParams?.block);
      if (Array.isArray(objectiveParams?.blocks)) objectiveParams.blocks.forEach(addTarget);
    }
  } else if (objectivePlaybook === 'produce') {
    const smeltFallback = objectiveParams?.input ? expectedSmeltOutputFor(objectiveParams.input) : null;
    addTarget(objectiveParams?.item ?? objectiveParams?.output ?? smeltFallback);
  } else if (objectivePlaybook === 'transfer') {
    if (objectiveParams?.mode === 'make_room') return { hasTargets: false, targets: [] };
    addTarget(objectiveParams?.item);
    if (Array.isArray(objectiveParams?.items)) {
      for (const entry of objectiveParams.items) {
        if (typeof entry === 'string') addTarget(entry);
        else if (isRecord(entry)) addTarget(entry.item);
      }
    } else if (isRecord(objectiveParams?.items)) {
      Object.keys(objectiveParams.items).forEach(addTarget);
    }
  }
  return { hasTargets: targets.length > 0, targets };
}

export function isObjectiveItemMatch(key: unknown, objectivePlaybook: string, objectiveParams: ObjectiveParams | null | undefined): boolean {
  if (typeof key !== 'string' || !key) return false;
  if (!ITEM_OBJECTIVE_PLAYBOOKS.has(objectivePlaybook)) return true;
  if (ACTION_LEDGER_KEYS.has(key)) return false;
  if (key === 'obtained' || key === 'confirmed') return true;
  if (objectivePlaybook === 'produce' && key === 'crafted') return true;
  if (objectivePlaybook === 'gather' && isRecord(objectiveParams?.quotas)) return Object.hasOwn(objectiveParams.quotas, stripMcPrefix(key));

  const { hasTargets, targets } = extractObjectiveTargets(objectivePlaybook, objectiveParams);
  if (!hasTargets) return objectivePlaybook === 'transfer';

  const cleanKey = stripMcPrefix(key);
  if (!cleanKey) return false;
  if (objectivePlaybook === 'gather' && objectiveParams?.recoverDrops === true) return targets.includes(cleanKey);

  for (const cleanTarget of targets) {
    if (objectivePlaybook !== 'gather') {
      if (cleanKey === cleanTarget) return true;
      continue;
    }
    const targetTag = Object.hasOwn(BLOCK_MATCH_GROUPS, cleanTarget) ? BLOCK_MATCH_GROUPS[cleanTarget][0] : null;
    if (targetTag === '#logs') {
      if (isLogItemName(cleanKey)) return true;
      continue;
    }
    if (targetTag === '#ores') {
      if (isOreItemName(cleanKey)) return true;
      continue;
    }
    if (resolveHarvestProducts(cleanTarget).includes(cleanKey)) return true;
    const isRegistryLike = /^[a-z0-9_]+$/.test(cleanTarget);
    if (!isRegistryLike && !Object.hasOwn(DISPLAY_FAMILY_MAP, cleanTarget)) {
      if (matchResourceCategory(cleanTarget, cleanKey)) return true;
      const targetLabel = matchResourceCategoryLabel(cleanTarget);
      const keyLabel = matchResourceCategoryLabel(cleanKey);
      if (targetLabel && keyLabel && targetLabel === keyLabel) return true;
    }
  }
  return false;
}

function deduplicateItemConfirmedKeys(out: Record<string, number>): Record<string, number> {
  const keys = Object.keys(out);
  const hasSpecificKey = keys.some((k) => !GENERIC_ITEM_CONFIRMED_KEYS.has(k));
  if (hasSpecificKey) {
    for (const genericKey of GENERIC_ITEM_CONFIRMED_KEYS) {
      delete out[genericKey];
    }
  } else if (keys.length > 1) {
    let kept: string | null = null;
    for (const genericKey of GENERIC_ITEM_CONFIRMED_PRECEDENCE) {
      if (Object.hasOwn(out, genericKey)) {
        if (kept === null) kept = genericKey;
        else delete out[genericKey];
      }
    }
  }
  return out;
}

export function filterObjectiveConfirmed(
  countsObj: unknown,
  objectivePlaybook: string,
  objectiveParams: ObjectiveParams | null | undefined,
  { deduplicate = true }: { deduplicate?: boolean } = {}
): Record<string, number> {
  if (!isRecord(countsObj)) {
    return Object.create(null);
  }
  const out: Record<string, number> = Object.create(null);
  const isItemObjective = ITEM_OBJECTIVE_PLAYBOOKS.has(objectivePlaybook);
  for (const [k, v] of Object.entries(countsObj)) {
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) continue;
    if (isItemObjective && !isObjectiveItemMatch(k, objectivePlaybook, objectiveParams)) continue;
    out[k] = (out[k] ?? 0) + v;
  }
  return isItemObjective && deduplicate ? deduplicateItemConfirmedKeys(out) : out;
}

export function sumConfirmedNumbers(confirmed: unknown, excludeKeys: Set<string> | null = null): number {
  if (!confirmed || typeof confirmed !== 'object') return 0;
  let sum = 0;
  for (const [k, v] of Object.entries(confirmed)) {
    if (excludeKeys && excludeKeys.has(k)) continue;
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) sum += v;
  }
  return sum;
}

function mergeConfirmedCounts(target: Record<string, number>, src: unknown, excludeKeys: Set<string> | null = null): void {
  if (!isRecord(src)) return;
  for (const [k, v] of Object.entries(src)) {
    if (excludeKeys && excludeKeys.has(k)) continue;
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
      target[k] = (target[k] ?? 0) + v;
    }
  }
}

export function mergeObjectiveCheckpointConfirmed(target: Record<string, number>, extracted: unknown, objectivePlaybook: string): void {
  if (!isRecord(extracted)) return;
  if (!ITEM_OBJECTIVE_PLAYBOOKS.has(objectivePlaybook)) {
    mergeConfirmedCounts(target, extracted);
    return;
  }
  let hasExtractedGeneric = false;
  for (const [k, v] of Object.entries(extracted)) {
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) continue;
    if (GENERIC_ITEM_CONFIRMED_KEYS.has(k)) {
      hasExtractedGeneric = true;
    } else {
      target[k] = (target[k] ?? 0) + v;
    }
  }
  if (!hasExtractedGeneric) return;

  let keptGenericKey: string | null = null;
  let genericSum = 0;
  for (const g of GENERIC_ITEM_CONFIRMED_PRECEDENCE) {
    const targetVal = Object.hasOwn(target, g) ? target[g] : undefined;
    const extractedVal = Object.hasOwn(extracted, g) ? extracted[g] : undefined;
    const hasTargetVal = typeof targetVal === 'number' && Number.isFinite(targetVal) && targetVal > 0;
    const hasExtractedVal = typeof extractedVal === 'number' && Number.isFinite(extractedVal) && extractedVal > 0;
    if ((hasTargetVal || hasExtractedVal) && keptGenericKey === null) {
      keptGenericKey = g;
    }
    if (Object.hasOwn(target, g)) {
      if (hasTargetVal) genericSum += targetVal;
      delete target[g];
    }
    if (hasExtractedVal) genericSum += extractedVal;
  }
  if (keptGenericKey !== null && genericSum > 0) {
    target[keptGenericKey] = genericSum;
  }
}

export function extractObjectiveConfirmed(
  segRes: SegmentResultView | null | undefined,
  retObj: PlaybookReturnObject | UnknownRecord | null | undefined,
  objectivePlaybook: string,
  params: ObjectiveParams | null | undefined,
  { includeProgress = true }: { includeProgress?: boolean } = {}
): Record<string, number> {
  const out: Record<string, number> = Object.create(null);
  const isItemObjective = ITEM_OBJECTIVE_PLAYBOOKS.has(objectivePlaybook);
  const excludeKeys = isItemObjective
    ? ACTION_LEDGER_KEYS
    : (objectivePlaybook === 'place' ? NON_PLACE_ACTION_LEDGER_KEYS : ACTION_LEDGER_KEYS);
  const retRec = asRecord(retObj);
  const recoveredDrops = asNumber(asRecord(retRec?.drops)?.recovered) ?? 0;
  if (params?.recoverDrops === true && !(recoveredDrops > 0)) return out;

  if (isRecord(retRec?.confirmed)) {
    mergeConfirmedCounts(out, retRec.confirmed, isItemObjective ? ACTION_LEDGER_KEYS : null);
    return isItemObjective ? filterObjectiveConfirmed(out, objectivePlaybook, params) : out;
  }
  if (isRecord(retRec?.confirmedByItem)) {
    mergeConfirmedCounts(out, retRec.confirmedByItem, isItemObjective ? ACTION_LEDGER_KEYS : null);
    return isItemObjective ? filterObjectiveConfirmed(out, objectivePlaybook, params) : out;
  }
  const progress = asRecord(segRes?.progress)?.confirmed;
  if (objectivePlaybook === 'gather' && isRecord(progress)) {
    const itemized = Object.entries(progress).filter(([key, qty]) => typeof qty === 'number' && Number.isFinite(qty) && qty > 0 &&
      !ACTION_LEDGER_KEYS.has(key) && !GENERIC_ITEM_CONFIRMED_KEYS.has(key));
    // A scalar count cannot relabel itemized evidence for another product.
    if (itemized.length) return filterObjectiveConfirmed(Object.fromEntries(itemized), objectivePlaybook, params);
  }
  const scalarKey = (fallback: string): string => {
    const paramItem = asString(params?.item);
    if (objectivePlaybook !== 'gather') return paramItem ?? fallback;
    if (params?.recoverDrops === true) return paramItem ?? fallback;
    const { targets } = extractObjectiveTargets(objectivePlaybook, params);
    const products = targets.length === 1 ? resolveHarvestProducts(targets[0]) : [];
    return products.length === 1 ? products[0] : fallback;
  };
  if (typeof retRec?.confirmed === 'number' && Number.isFinite(retRec.confirmed)) {
    if (retRec.confirmed > 0) {
      out[scalarKey('confirmed')] = retRec.confirmed;
    }
    return isItemObjective ? filterObjectiveConfirmed(out, objectivePlaybook, params) : out;
  }
  if (typeof retRec?.obtained === 'number' && Number.isFinite(retRec.obtained)) {
    if (retRec.obtained > 0) {
      out[scalarKey('obtained')] = retRec.obtained;
    }
    return isItemObjective ? filterObjectiveConfirmed(out, objectivePlaybook, params) : out;
  }
  if (includeProgress && isRecord(progress)) {
    mergeConfirmedCounts(out, progress, excludeKeys);
    return isItemObjective ? filterObjectiveConfirmed(out, objectivePlaybook, params) : out;
  }
  return out;
}

export function isZeroRemaining(rem: unknown): boolean {
  if (rem === 0) return true;
  if (Array.isArray(rem)) return rem.length === 0;
  if (isRecord(rem)) {
    return Object.values(rem).every((v) => typeof v === 'number' && Number.isFinite(v) && v <= 0);
  }
  return false;
}

export function hasObjectiveCompletionEvidence({
  retObj,
  segRes,
  checkpoint,
  objectivePlaybook,
  objectiveParams,
  isRecovery = false,
}: CompletionEvidenceInput = {}): boolean {
  const retRec = asRecord(retObj);
  if (!retRec || retRec.status !== 'ok' || retRec.continue === true) return false;
  if (segRes?.state !== J.OK || segRes?.error || segRes.effects === FX.UNKNOWN || hasUnconfirmedEvidence(retRec)) return false;
  if (hasNonEmptyLength(retRec.unresolved) || hasNonEmptyLength(retRec.failed)) return false;
  if (typeof retRec.reason === 'string' && retRec.reason && !BENIGN_COMPLETION_REASONS.has(retRec.reason)) return false;
  const playbook = typeof objectivePlaybook === 'string' ? objectivePlaybook : '';
  if (!isRecovery && playbook === 'survey') {
    return Array.isArray(retRec.candidates) && typeof retRec.count === 'number' &&
      (retRec.remaining === undefined || isZeroRemaining(retRec.remaining));
  }
  const recoveredDrops = asNumber(asRecord(retRec.drops)?.recovered) ?? 0;
  if (objectiveParams?.recoverDrops === true && !(recoveredDrops > 0)) return false;
  const allowFiniteTendRemaining =
    !isRecovery &&
    playbook === 'tend' &&
    segRes?.effects === FX.CONFIRMED &&
    typeof retRec.remaining === 'number' &&
    Number.isFinite(retRec.remaining) &&
    retRec.remaining >= 0;
  if (!allowFiniteTendRemaining && !isZeroRemaining(retRec.remaining)) return false;

  const isItemObjective = ITEM_OBJECTIVE_PLAYBOOKS.has(playbook);
  const excludeKeys = isItemObjective ? ACTION_LEDGER_KEYS : null;
  const filteredRetObj = extractObjectiveConfirmed(segRes, retRec, playbook, objectiveParams, { includeProgress: false });
  const filteredCheckpointObj = !isRecovery
    ? (isItemObjective
        ? filterObjectiveConfirmed(checkpoint?.confirmed, playbook, objectiveParams, { deduplicate: false })
        : (checkpoint?.confirmed ?? null))
    : null;
  const bestTotal = Math.max(
    sumConfirmedNumbers(filteredRetObj, excludeKeys),
    isRecovery ? 0 : sumConfirmedNumbers(filteredCheckpointObj, excludeKeys)
  );
  const req = resolveObjectiveRequirements(playbook, objectiveParams);
  const hasGain = bestTotal > 0 || (Number(retRec.harvested) > 0) || (Number(retRec.replanted) > 0);
  const allowAlreadySatisfiedEmpty = retRec.reason === 'already_satisfied' && req.totalCount === null && !(req.byItem?.size);
  const retCp = asRecord(retRec.checkpoint);
  const initialCount = asNumber(retCp?.initialCount);
  const paramTarget = asNumber(objectiveParams?.target);
  const satisfiedEmpty = allowAlreadySatisfiedEmpty || retRec.reason === 'no_crops_found' ||
    (playbook === 'sustain' && segRes?.effects === FX.CONFIRMED && isZeroRemaining(retRec.remaining)) ||
    (playbook === 'gather' && paramTarget !== undefined &&
      initialCount !== undefined && initialCount >= paramTarget) ||
    (playbook === 'transfer' && objectiveParams?.mode === 'make_room' &&
      asNumber(retCp?.freeSlots) !== undefined);
  if (!hasGain && !satisfiedEmpty) return false;
  if (req.totalCount !== null && bestTotal < req.totalCount) {
    return false;
  }
  if (req.byItem && req.byItem.size > 0) {
    const sumNamedForItem = (obj: unknown, reqItem: string): number => {
      if (!isRecord(obj)) return 0;
      let sum = 0;
      for (const [k, v] of Object.entries(obj)) {
        if (GENERIC_ITEM_CONFIRMED_KEYS.has(k) || (excludeKeys && excludeKeys.has(k))) continue;
        if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) continue;
        if (stripMcPrefix(k) === reqItem) sum += v;
      }
      return sum;
    };
    for (const [reqItem, reqNeed] of req.byItem) {
      const retNamed = sumNamedForItem(filteredRetObj, reqItem);
      const cpNamed = isRecovery ? 0 : sumNamedForItem(filteredCheckpointObj, reqItem);
      if (Math.max(retNamed, cpNamed) < reqNeed) {
        return false;
      }
    }
  }
  return true;
}

export function resolveObjectiveRequirements(objectivePlaybook: string, objectiveParams: ObjectiveParams | null | undefined): ObjectiveRequirements {
  if (objectivePlaybook === 'gather' && isRecord(objectiveParams?.quotas)) {
    const byItem = new Map<string, number>();
    for (const [k, v] of Object.entries(objectiveParams.quotas)) {
      if (typeof v === 'number') byItem.set(k, v);
    }
    return { totalCount: sumConfirmedNumbers(objectiveParams.quotas), byItem };
  }
  const rawNetGain = objectiveParams?.net_gain;
  const positiveNetGain =
    typeof rawNetGain === 'number' && Number.isFinite(rawNetGain) && rawNetGain > 0 ? rawNetGain : null;

  if (objectivePlaybook === 'transfer' && objectiveParams?.mode !== 'make_room' && objectiveParams?.items != null) {
    const byItem = new Map<string, number>();
    let unnamedCount = 0;
    if (Array.isArray(objectiveParams.items)) {
      for (const entry of objectiveParams.items) {
        if (isRecord(entry) && typeof entry.count === 'number' && Number.isFinite(entry.count) && entry.count > 0) {
          const cleanItem = stripMcPrefix(entry.item);
          if (cleanItem) {
            byItem.set(cleanItem, (byItem.get(cleanItem) ?? 0) + entry.count);
          } else {
            unnamedCount += entry.count;
          }
        }
      }
    } else if (isRecord(objectiveParams.items)) {
      for (const [rawItem, v] of Object.entries(objectiveParams.items)) {
        if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
          const cleanItem = stripMcPrefix(rawItem);
          if (cleanItem) {
            byItem.set(cleanItem, (byItem.get(cleanItem) ?? 0) + v);
          } else {
            unnamedCount += v;
          }
        }
      }
    }
    let itemSum = unnamedCount;
    for (const c of byItem.values()) itemSum += c;
    const rawTotal = Math.max(itemSum, positiveNetGain ?? 0);
    return {
      totalCount: rawTotal > 0 ? rawTotal : null,
      byItem: byItem.size > 0 ? byItem : null,
    };
  }

  if (positiveNetGain !== null) {
    return { totalCount: positiveNetGain, byItem: null };
  }
  if (!ITEM_OBJECTIVE_PLAYBOOKS.has(objectivePlaybook)) {
    return { totalCount: null, byItem: null };
  }
  if (objectiveParams?.mode === 'make_room' || objectiveParams?.target != null) {
    return { totalCount: null, byItem: null };
  }
  const val = objectiveParams?.count;
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    return { totalCount: val, byItem: null };
  }
  return { totalCount: null, byItem: null };
}

export function planStockGoal(playbook: string, params: ObjectiveParams): MissionStockGoal | null {
  if (params.recoverDrops === true) return null;
  const { totalCount } = resolveObjectiveRequirements(playbook, params);
  if (playbook === 'gather' && isRecord(params.quotas)) {
    const byItem: Record<string, number> = Object.create(null);
    for (const [k, v] of Object.entries(params.quotas)) {
      if (typeof v === 'number') byItem[k] = v;
    }
    return { byItem, absolute: params.basis !== 'net_gain' };
  }
  if (playbook === 'gather' || playbook === 'produce') {
    const targetVal = asNumber(params.target);
    return { total: targetVal ?? totalCount, absolute: params.target != null };
  }
  if (playbook !== 'transfer' || params.mode === 'make_room') return null;
  const byItem: Record<string, number> = Object.create(null);
  const rawEntries = Array.isArray(params.items)
    ? params.items
    : (params.item ? [params.item] : []);
  const paramCount = asNumber(params.count);
  for (const entry of rawEntries) {
    const item = typeof entry === 'string' ? entry : (isRecord(entry) ? asString(entry.item) : undefined);
    const entryCount = isRecord(entry) ? asNumber(entry.count) : undefined;
    const count = entryCount ?? paramCount ?? (params.mode === 'restock' ? 1 : null);
    if (!count || !item) return null; // Flexible transfers don't promise a fixed quantity.
    byItem[item] = (byItem[item] ?? 0) + count;
  }
  const transferMode = asString(params.mode);
  return Object.keys(byItem).length ? { byItem, absolute: params.mode === 'restock', transferMode } : null;
}

export function objectiveInventory(body: MissionBodyInput, playbook: string, params: ObjectiveParams | null | undefined): Record<string, number> {
  const slotFn = body && typeof body.slotSnapshot === 'function' ? body.slotSnapshot : null;
  const inventory = asRecord(slotFn ? slotFn.call(body) : null);
  const bodyEpoch = body?.epoch;
  if (!inventory || inventory.stale || inventory.epoch !== bodyEpoch) {
    throw new ContractError(E.INTERRUPTED, 'Objective inventory is not current.', {
      hint: 'Call mc.observe({ what: "state" }) or close open windows to resync player slots before retrying.',
      details: { reason: 'inventory_unobserved', wholeCallNotSent: true },
    });
  }
  const counts: Record<string, number> = Object.create(null);
  const slots = Array.isArray(inventory.slots) ? inventory.slots : [];
  for (const rawSlot of slots) {
    const slot = asRecord(rawSlot);
    const name = asString(slot?.name);
    const count = asNumber(slot?.count);
    if (slot && slot.state !== 'present_unknown' && name && count !== undefined && count > 0 && isObjectiveItemMatch(name, playbook, params)) {
      counts[name] = (counts[name] ?? 0) + count;
    }
  }
  return counts;
}

export async function ensureFreshObjectiveInventory(
  body: (MissionBodyInput & { hasPendingWrite?: () => boolean; syncPlayerSlots?: (timeoutMs?: number) => Promise<unknown> }) | null | undefined,
  playbook: string,
  params: ObjectiveParams | null | undefined,
  timeoutMs = 1200,
): Promise<Record<string, number>> {
  const recBody = asRecord(body);
  const slotFn = body && typeof body.slotSnapshot === 'function' ? body.slotSnapshot : null;
  const inv = asRecord(slotFn ? slotFn.call(body) : null);
  const bodyEpoch = body?.epoch;
  const hasPendingFn = typeof recBody?.hasPendingWrite === 'function' ? (recBody.hasPendingWrite as () => boolean) : null;
  const syncFn = typeof recBody?.syncPlayerSlots === 'function' ? (recBody.syncPlayerSlots as (ms?: number) => Promise<unknown>) : null;
  const hasPending = Boolean(inv?.pendingWrite || hasPendingFn?.call(body));
  const cursorUnknown = Boolean(inv?.cursorUnknown);
  if (inv && inv.stale === true && inv.epoch === bodyEpoch && !hasPending && !cursorUnknown && syncFn) {
    await Promise.race([
      Promise.resolve(syncFn.call(body, timeoutMs)).catch(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, Math.max(50, timeoutMs))),
    ]);
  }
  return objectiveInventory(body, playbook, params);
}

export function refreshPlanStock(state: MissionObjectiveState, goal: MissionStockGoal, counts: Record<string, number>): Record<string, number> {
  const baseline = (state.inventoryBaseline ??= counts);
  const confirmed: Record<string, number> = Object.create(null);
  if (goal.byItem) {
    const remainingByItem: Record<string, number> = Object.create(null);
    state.remainingByItem = remainingByItem;
    for (const [item, target] of Object.entries(goal.byItem)) {
      const credited = goal.transferMode && !goal.absolute ? state.transferred?.[item] ?? 0
        : Math.max(0, (counts[item] ?? 0) - (goal.absolute ? 0 : baseline[item] ?? 0));
      if (credited > 0) confirmed[item] = Math.min(credited, target);
      remainingByItem[item] = Math.max(0, target - credited);
    }
    state.remaining = sumConfirmedNumbers(remainingByItem);
  } else {
    const baselineTotal = sumConfirmedNumbers(baseline);
    const currentTotal = sumConfirmedNumbers(counts);
    let net = Math.max(0, currentTotal - baselineTotal);
    const goalTotal = goal.total ?? 0;
    state.remaining = Math.max(0, goalTotal - (goal.absolute ? currentTotal : net));
    for (const [item, count] of Object.entries(counts)) {
      const gain = Math.min(net, count - (baseline[item] ?? 0));
      if (gain > 0) {
        confirmed[item] = gain;
        net -= gain;
      }
    }
  }
  return confirmed;
}

export function captureTransfer(
  body: MissionBodyInput,
  state: MissionObjectiveState,
  goal: MissionStockGoal,
  params: ObjectiveParams | null | undefined,
  cap: string,
  args: UnknownRecord
): ((res: unknown) => void) | undefined {
  const byItem = goal.byItem;
  if (!byItem) return undefined;
  const credit = (item: unknown, amount: unknown) => {
    if (typeof item !== 'string' || !Object.hasOwn(byItem, item) || typeof amount !== 'number' || !(amount > 0)) return;
    const transferred = (state.transferred ??= Object.create(null));
    transferred[item] = (transferred[item] ?? 0) + amount;
  };
  if (goal.transferMode === 'give') {
    if (cap !== 'mc.drop' || args.toPlayer !== params?.toPlayer) return undefined;
    return (res: unknown) => {
      const resRec = asRecord(res);
      const proof = classifyReceipt(toClassifiableReceipt(resRec));
      if (proof.canContinue && !proof.isNotSent) credit(resRec?.item, resRec?.count);
    };
  }
  const action = asString(args.action);
  if (goal.absolute || cap !== 'mc.window' || !action || !['move', 'quickMove'].includes(action)) return undefined;
  const inspectFn = body && typeof (body as { inspectWindow?: unknown }).inspectWindow === 'function'
    ? (body as { inspectWindow: () => unknown }).inspectWindow
    : null;
  const win = asRecord(inspectFn ? inspectFn.call(body) : null);
  if (!win) return undefined;
  const inventoryStart = asNumber(win.inventoryStart) ?? 0;
  if (win.isPlayerInventory || (args.windowId != null && args.windowId !== win.id)) return undefined;
  const from = asNumber(args.from ?? args.slot);
  if (from === undefined) return undefined;
  const intoPlayer = from < inventoryStart;
  const to = asNumber(args.to);
  if (
    intoPlayer !== (goal.transferMode === 'fetch') ||
    (to !== undefined && (to < inventoryStart) === (from < inventoryStart))
  ) return undefined;
  const rawSlots = intoPlayer ? win.containerSlots : win.playerSlots;
  const slots = Array.isArray(rawSlots) ? rawSlots : [];
  const matched = slots.find((rawSlot) => {
    const slot = asRecord(rawSlot);
    return slot !== null && (intoPlayer ? slot.slot : slot.windowSlot) === from;
  });
  const item = asString(asRecord(matched)?.name);
  return (res: unknown) => {
    const resRec = asRecord(res);
    const proof = classifyReceipt(toClassifiableReceipt(resRec));
    if (proof.isUnknown || proof.isNotSent || proof.isRejected) return;
    const changedSlots = Array.isArray(resRec?.changedSlots) ? resRec.changedSlots : null;
    const playerDelta = changedSlots?.reduce<number>((total, rawChange) => {
      const change = asRecord(rawChange);
      const slotNum = asNumber(change?.slot);
      if (slotNum === undefined || slotNum < inventoryStart) return total;
      const after = asRecord(change?.after);
      const before = asRecord(change?.before);
      const afterCount = after && after.name === item ? (asNumber(after.count) ?? 0) : 0;
      const beforeCount = before && before.name === item ? (asNumber(before.count) ?? 0) : 0;
      return total + afterCount - beforeCount;
    }, 0);
    credit(item, playerDelta !== undefined ? (intoPlayer ? playerDelta : -playerDelta) : resRec?.count);
  };
}
