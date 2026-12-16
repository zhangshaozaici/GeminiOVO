import {
  EFFECT_CERTAINTY as FX,
  JOB_STATES as J,
  classifyReceipt,
  computeCraftMaterialDemand,
  isValidPoint,
  type ActionReceipt as ContractActionReceipt,
} from '../contracts/index.js';
import { hasUnconfirmedEvidence } from '../runner/index.js';
import { observeFromSlotSnapshot } from './inventory-observation.js';
import {
  asNumber,
  asRecord,
  asString,
  isRecord,
  type Point3,
  type UnknownRecord,
} from './types.js';

export const SMELT_PHASES = Object.freeze({
  SMELT_LOADED: 'smelt_loaded',
  DUE_FOR_CHECK: 'due_for_check',
  SMELT_COLLECTED: 'smelt_collected',
  SHORTFALL: 'shortfall',
  RECONCILE_REQUIRED: 'reconcile_required',
  CANCELLED: 'cancelled',
} as const);

export type SmeltWatchPhase = (typeof SMELT_PHASES)[keyof typeof SMELT_PHASES];

export const ACTIVE_WATCH_PHASES = new Set<SmeltWatchPhase>([
  SMELT_PHASES.SMELT_LOADED,
  SMELT_PHASES.DUE_FOR_CHECK,
  SMELT_PHASES.SHORTFALL,
  SMELT_PHASES.RECONCILE_REQUIRED,
]);

export const TERMINAL_WATCH_PHASES = new Set<SmeltWatchPhase>([
  SMELT_PHASES.SMELT_COLLECTED,
  SMELT_PHASES.CANCELLED,
]);

export interface SmeltReconciliationClue {
  operation: string;
  stationPos: Point3 | null;
  dimension: string | null;
  item: string | null;
  inputItem: string | null;
  expectedDelta: number | null;
  reason?: string;
}

export interface SmeltWatchRecord {
  watchId: string;
  worldKey: string;
  dimension: string;
  furnacePos: Point3;
  furnaceType: string;
  inputItem: string | null;
  outputItem: string;
  targetCount: number;
  collectedCount: number;
  remaining: number;
  loadedInput: number;
  fuelUnits: number;
  cookTicks: number;
  dueAt: number | null;
  phase: SmeltWatchPhase;
  objectiveComplete: boolean;
  shortfallReason: string | null;
  stillSmelting: boolean;
  furnaceSnapshot: UnknownRecord | null;
  reconciliation: SmeltReconciliationClue | null;
  planId: string | null;
  planRev: number | null;
  jobId: string | null;
  epoch: number;
  stopGeneration: number;
  createdAt: number;
  updatedAt: number;
  dueTriggeredAt: number | null;
  dueEventSeq: number | null;
  suppressed?: boolean;
}

export type SmeltWatchMatchKind = 'none' | 'unique' | 'ambiguous';

export interface SmeltWatchMatchResult<TWatch extends SmeltWatchRecord = SmeltWatchRecord> {
  kind: SmeltWatchMatchKind;
  watch: TWatch | null;
  candidates: TWatch[];
}

export interface SmeltWatchMatchCriteria<TWatch extends SmeltWatchRecord = SmeltWatchRecord> {
  watches: Iterable<TWatch>;
  worldKey?: string;
  dimension?: string | null;
  furnacePos?: Point3 | null;
  outputItem?: string | null;
  planId?: string | null;
  planRev?: number | null;
  currentEpoch: number;
  currentStopGen: number;
  isPlanCurrent?: ((planId: string, planRev: number) => boolean) | null;
  activeOnly?: boolean;
  excludeReconcileRequired?: boolean;
  requirePositiveRemaining?: boolean;
  allowLocationFallbackWhenItemUnknown?: boolean;
  allowUnownedFallback?: boolean;
  requireExactPlanOwnership?: boolean;
}

function floorPoint(raw: unknown): Point3 | null {
  if (!isValidPoint(raw)) return null;
  return { x: Math.floor(raw.x), y: Math.floor(raw.y), z: Math.floor(raw.z) };
}

export function stripPrefix(name: unknown): string {
  return typeof name === 'string' ? name.trim().replace(/^minecraft:/, '') : '';
}

export function furnaceLocationKey(worldKey: string, dimension: string, pos: Point3): string {
  return `${worldKey}|${dimension}|${pos.x},${pos.y},${pos.z}`;
}

export function resolveSmeltStationPos(params: UnknownRecord | null, retObj: UnknownRecord | null = null): Point3 | null {
  return floorPoint(
    retObj?.stationPos ??
      asRecord(retObj?.reconciliation)?.stationPos ??
      params?.stationPos ??
      params?.furnacePos ??
      params?.pos,
  );
}

function samePos(a: Point3, b: Point3): boolean {
  return a.x === b.x && a.y === b.y && a.z === b.z;
}

function lookupNormalizedItemCount(mapObj: UnknownRecord, item: string): number {
  for (const [k, v] of Object.entries(mapObj)) {
    if (stripPrefix(k) === item && typeof v === 'number' && Number.isFinite(v) && v > 0) {
      return Math.floor(v);
    }
  }
  return 0;
}

export function extractCollectedDelta(retObj: UnknownRecord | null, item: string): number {
  if (!retObj) return 0;
  const cleanItem = stripPrefix(item);
  const byItem = asRecord(retObj.confirmedByItem);
  if (byItem && Object.keys(byItem).length > 0) {
    return cleanItem ? lookupNormalizedItemCount(byItem, cleanItem) : 0;
  }
  const confObj = asRecord(retObj.confirmed);
  if (confObj && Object.keys(confObj).length > 0) {
    if (cleanItem) return lookupNormalizedItemCount(confObj, cleanItem);
    let sum = 0;
    for (const v of Object.values(confObj)) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) sum += Math.floor(v);
    }
    return sum;
  }
  const explicitItem = stripPrefix(retObj.item);
  if (cleanItem && explicitItem && explicitItem !== cleanItem) {
    return 0;
  }
  const scalar = asNumber(retObj.confirmed);
  if (scalar !== undefined && scalar > 0) return Math.floor(scalar);
  const produced = asNumber(retObj.produced);
  if (produced !== undefined && produced > 0) return Math.floor(produced);
  return 0;
}

export function extractReconciliation(
  retObj: UnknownRecord | null,
  params: UnknownRecord | null,
  fallbackOp: string,
): SmeltReconciliationClue {
  const raw = asRecord(retObj?.reconciliation);
  const pos = floorPoint(raw?.stationPos ?? retObj?.stationPos ?? params?.stationPos ?? params?.furnacePos ?? params?.pos);
  const dim = asString(raw?.dimension) ?? asString(retObj?.dimension) ?? null;
  const item = stripPrefix(raw?.item ?? retObj?.item ?? params?.output ?? params?.item) || null;
  const inputItem = stripPrefix(raw?.inputItem ?? retObj?.inputItem ?? params?.input) || null;
  const expectedDelta = asNumber(raw?.expectedDelta) ?? asNumber(retObj?.remaining) ?? asNumber(params?.count) ?? null;
  const reason = asString(raw?.reason) ?? asString(retObj?.reason) ?? undefined;
  return {
    operation: asString(raw?.operation) ?? fallbackOp,
    stationPos: pos,
    dimension: dim,
    item,
    inputItem,
    expectedDelta,
    ...(reason ? { reason } : {}),
  };
}

/**
 * Pure check for whether a segment result represents a server-confirmed asynchronous
 * smelt load handoff (`produce` with `method: 'smelt'`, `wait: false`).
 * This finishes the load step cleanly WITHOUT declaring the whole smelting objective complete.
 */
export function isAsyncSmeltLoadedReceipt(
  retObj: UnknownRecord | null | undefined,
  segRes: { state?: string; error?: unknown; effects?: string } | null | undefined,
  objectivePlaybook: string | null | undefined,
  objectiveParams: UnknownRecord | null | undefined,
): boolean {
  if (objectivePlaybook !== 'produce') return false;
  if (objectiveParams?.method !== 'smelt' || objectiveParams?.wait !== false) return false;
  if (!retObj || retObj.status !== 'ok' || retObj.reason !== 'smelt_loaded' || retObj.loaded !== true) return false;
  if (!segRes || segRes.state !== J.OK || segRes.error || segRes.effects === FX.UNKNOWN) return false;
  if (classifyReceipt(retObj as ContractActionReceipt).isUnknown || hasUnconfirmedEvidence(retObj)) return false;
  return isValidPoint(retObj.stationPos);
}

export function requiredCountForStep(
  invocation: UnknownRecord,
  watchedItem: string,
  inventoryCounts: Readonly<Record<string, number>> = {},
): number {
  const playbook = asString(invocation.playbook);
  const params = asRecord(invocation.params);
  if (!playbook || !params || !watchedItem) return 0;
  if (playbook === 'produce') {
    if (params.method === 'smelt') return 0;
    const target = stripPrefix(params.item);
    const count = Math.max(1, Math.floor(asNumber(params.count) ?? 1));
    if (target === watchedItem) return count;
    const demand = computeCraftMaterialDemand(target, count, inventoryCounts);
    if (demand.known && Object.hasOwn(demand.ingredients, watchedItem)) {
      return demand.ingredients[watchedItem];
    }
    return 0;
  }
  const direct = stripPrefix(params.item ?? params.block);
  if (direct === watchedItem) {
    return Math.max(1, Math.floor(asNumber(params.count) ?? asNumber(params.target) ?? 1));
  }
  if (Array.isArray(params.items)) {
    let total = 0;
    for (const entry of params.items) {
      if (typeof entry === 'string' && stripPrefix(entry) === watchedItem) {
        total += Math.max(1, Math.floor(asNumber(params.count) ?? 1));
      } else if (isRecord(entry) && stripPrefix(entry.item) === watchedItem) {
        total += Math.max(1, Math.floor(asNumber(entry.count) ?? asNumber(params.count) ?? 1));
      }
    }
    return total;
  }
  if (isRecord(params.items)) {
    const v = asNumber(params.items[watchedItem]);
    if (v !== undefined && v > 0) return Math.floor(v);
  }
  return 0;
}

export function countOwnedFromSlotSnapshot(slotSnapshot: unknown, item: string, expectedEpoch?: number): number | null {
  const obs = observeFromSlotSnapshot(slotSnapshot, expectedEpoch);
  if (!obs.ok) return null;
  return obs.minCount(item);
}

/**
 * Hard-filters smelt watch candidates on non-negotiable world/dimension/station/item/epoch/plan
 * constraints FIRST, then classifies the result as none, unique, or ambiguous.
 * Never falls back across dimensions or distinct active planIds.
 */
export function selectMatchingSmeltWatches<TWatch extends SmeltWatchRecord>(
  opts: SmeltWatchMatchCriteria<TWatch>,
): SmeltWatchMatchResult<TWatch> {
  const candidates: TWatch[] = [];
  for (const watch of opts.watches) {
    if (opts.activeOnly) {
      if (!ACTIVE_WATCH_PHASES.has(watch.phase)) continue;
      if (watch.epoch !== opts.currentEpoch || watch.stopGeneration !== opts.currentStopGen || watch.suppressed === true) {
        continue;
      }
      if (
        watch.phase !== SMELT_PHASES.RECONCILE_REQUIRED &&
        watch.planId &&
        watch.planRev !== null &&
        opts.isPlanCurrent &&
        !opts.isPlanCurrent(watch.planId, watch.planRev)
      ) {
        continue;
      }
    }
    if (opts.excludeReconcileRequired && watch.phase === SMELT_PHASES.RECONCILE_REQUIRED) continue;
    if (opts.requirePositiveRemaining && watch.remaining <= 0) continue;
    if (opts.worldKey && watch.worldKey !== opts.worldKey) continue;
    if (opts.dimension && watch.dimension !== opts.dimension) continue;
    if (opts.furnacePos && !samePos(watch.furnacePos, opts.furnacePos)) continue;
    if (opts.outputItem) {
      if (watch.outputItem !== opts.outputItem) continue;
    } else if (!opts.allowLocationFallbackWhenItemUnknown) {
      continue;
    }

    if (opts.planId) {
      if (watch.planId && watch.planId !== opts.planId) continue;
      if (watch.planId === opts.planId && opts.planRev != null && watch.planRev !== null && watch.planRev !== opts.planRev) {
        continue;
      }
      if (opts.requireExactPlanOwnership && watch.planId !== opts.planId) continue;
    } else if (opts.requireExactPlanOwnership && watch.planId != null) {
      continue;
    }

    candidates.push(watch);
  }

  if (candidates.length === 0) {
    return { kind: 'none', watch: null, candidates: [] };
  }

  if (opts.planId) {
    const owned = candidates.filter((w) => w.planId === opts.planId);
    if (owned.length === 1) return { kind: 'unique', watch: owned[0], candidates: owned };
    if (owned.length > 1) return { kind: 'ambiguous', watch: null, candidates: owned };
    if (!opts.allowUnownedFallback) return { kind: 'none', watch: null, candidates: [] };
    if (candidates.length === 1) return { kind: 'unique', watch: candidates[0], candidates };
    return { kind: 'ambiguous', watch: null, candidates };
  }

  if (candidates.length === 1) {
    return { kind: 'unique', watch: candidates[0], candidates };
  }
  return { kind: 'ambiguous', watch: null, candidates };
}
