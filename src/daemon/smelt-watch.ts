import {
  CONNECTION_STATES as C,
  EFFECT_CERTAINTY as FX,
  JOB_STATES as J,
  classifyReceipt,
  isValidPoint,
  type ActionReceipt as ContractActionReceipt,
} from '../contracts/index.js';
import { hasUnconfirmedEvidence } from '../runner/index.js';
import {
  asNumber,
  asRecord,
  asString,
  isRecord,
  type DaemonEventRecord,
  type Point3,
  type StopLatchLike,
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

export interface SmeltStepDependencyBlock {
  watch: SmeltWatchRecord;
  item: string;
  required: number;
  owned: number;
  remaining: number;
  phase: SmeltWatchPhase;
}

export interface SmeltReminderToken {
  watchId: string;
  planId?: string | null;
  planRev?: number | null;
  epoch?: number;
  stopGeneration?: number;
  now?: number;
}

export type SmeltReminderResult =
  | { accepted: true; watch: SmeltWatchRecord; event: DaemonEventRecord | null }
  | { accepted: false; reason: string; watch?: SmeltWatchRecord };

export interface SmeltEventLogPort {
  append: (type: string, data?: UnknownRecord, opts?: UnknownRecord) => DaemonEventRecord;
}

export interface SmeltWatchManagerOptions {
  events?: SmeltEventLogPort | null;
  getEpoch?: () => number;
  getState?: () => string;
  getStopLatch?: () => StopLatchLike | null | undefined;
  isClosed?: () => boolean;
  isDisconnecting?: () => boolean;
  hasPendingOwnerDirective?: () => boolean;
  isPlanCurrent?: (planId: string, planRev: number) => boolean;
  clock?: () => number;
}

// Vanilla MC 1.20.1 craft ingredients for common smelted outputs so downstream steps
// (e.g. crafting a bucket) never launch before ingots are actually verified in inventory.
const CRAFT_SMELT_INGREDIENTS: Readonly<Record<string, Readonly<Record<string, number>>>> = Object.freeze({
  bucket: { iron_ingot: 3 },
  shears: { iron_ingot: 2 },
  shield: { iron_ingot: 1 },
  flint_and_steel: { iron_ingot: 1 },
  compass: { iron_ingot: 4 },
  minecart: { iron_ingot: 5 },
  rail: { iron_ingot: 6 },
  hopper: { iron_ingot: 5 },
  cauldron: { iron_ingot: 7 },
  anvil: { iron_ingot: 31 },
  piston: { iron_ingot: 1 },
  smithing_table: { iron_ingot: 2 },
  blast_furnace: { iron_ingot: 5 },
  iron_pickaxe: { iron_ingot: 3 },
  iron_axe: { iron_ingot: 3 },
  iron_sword: { iron_ingot: 2 },
  iron_shovel: { iron_ingot: 1 },
  iron_hoe: { iron_ingot: 2 },
  iron_helmet: { iron_ingot: 5 },
  iron_chestplate: { iron_ingot: 8 },
  iron_leggings: { iron_ingot: 7 },
  iron_boots: { iron_ingot: 4 },
  iron_block: { iron_ingot: 9 },
  iron_door: { iron_ingot: 6 },
  iron_trapdoor: { iron_ingot: 4 },
  iron_bars: { iron_ingot: 6 },
  golden_apple: { gold_ingot: 8 },
  golden_helmet: { gold_ingot: 5 },
  golden_chestplate: { gold_ingot: 8 },
  golden_leggings: { gold_ingot: 7 },
  golden_boots: { gold_ingot: 4 },
  golden_pickaxe: { gold_ingot: 3 },
  golden_sword: { gold_ingot: 2 },
  clock: { gold_ingot: 4 },
  powered_rail: { gold_ingot: 6 },
  gold_block: { gold_ingot: 9 },
  copper_block: { copper_ingot: 9 },
  lightning_rod: { copper_ingot: 3 },
  spyglass: { copper_ingot: 2 },
  glass_bottle: { glass: 3 },
  glass_pane: { glass: 6 },
  bricks: { brick: 4 },
});

const ACTIVE_WATCH_PHASES = new Set<SmeltWatchPhase>([
  SMELT_PHASES.SMELT_LOADED,
  SMELT_PHASES.DUE_FOR_CHECK,
  SMELT_PHASES.SHORTFALL,
  SMELT_PHASES.RECONCILE_REQUIRED,
]);

function floorPoint(raw: unknown): Point3 | null {
  if (!isValidPoint(raw)) return null;
  return { x: Math.floor(raw.x), y: Math.floor(raw.y), z: Math.floor(raw.z) };
}

function stripPrefix(name: unknown): string {
  return typeof name === 'string' ? name.trim().replace(/^minecraft:/, '') : '';
}

function furnaceLocationKey(worldKey: string, dimension: string, pos: Point3): string {
  return `${worldKey}|${dimension}|${pos.x},${pos.y},${pos.z}`;
}

function extractCollectedDelta(retObj: UnknownRecord | null, item: string): number {
  if (!retObj) return 0;
  const byItem = asRecord(retObj.confirmedByItem);
  if (byItem && item) {
    const exact = asNumber(byItem[item]);
    if (exact !== undefined && exact > 0) return Math.floor(exact);
  }
  const confObj = asRecord(retObj.confirmed);
  if (confObj) {
    if (item) {
      const exact = asNumber(confObj[item]);
      if (exact !== undefined && exact > 0) return Math.floor(exact);
    }
    let sum = 0;
    for (const v of Object.values(confObj)) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) sum += Math.floor(v);
    }
    return sum;
  }
  const scalar = asNumber(retObj.confirmed);
  if (scalar !== undefined && scalar > 0) return Math.floor(scalar);
  const produced = asNumber(retObj.produced);
  if (produced !== undefined && produced > 0) return Math.floor(produced);
  return 0;
}

function extractReconciliation(retObj: UnknownRecord | null, params: UnknownRecord | null, fallbackOp: string): SmeltReconciliationClue {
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

function requiredCountForStep(invocation: UnknownRecord, watchedItem: string): number {
  const playbook = asString(invocation.playbook);
  const params = asRecord(invocation.params);
  if (!playbook || !params || !watchedItem) return 0;
  if (playbook === 'produce') {
    if (params.method === 'smelt') return 0;
    const target = stripPrefix(params.item);
    const count = Math.max(1, Math.floor(asNumber(params.count) ?? 1));
    if (target === watchedItem) return count;
    const ing = CRAFT_SMELT_INGREDIENTS[target];
    if (ing && Object.hasOwn(ing, watchedItem)) {
      return ing[watchedItem] * count;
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

function countOwnedFromSlotSnapshot(slotSnapshot: unknown, item: string, expectedEpoch?: number): number | null {
  const snap = asRecord(slotSnapshot);
  if (!snap || snap.stale === true || snap.cursorUnknown === true || snap.pendingWrite === true) return null;
  if (expectedEpoch !== undefined && snap.epoch !== undefined && snap.epoch !== expectedEpoch) return null;
  if (!Array.isArray(snap.slots)) return null;
  let total = 0;
  for (const raw of snap.slots) {
    const s = asRecord(raw);
    if (!s || s.state === 'present_unknown') continue;
    const name = stripPrefix(s.name);
    const count = asNumber(s.count);
    if (name === item && count !== undefined && count > 0) total += Math.floor(count);
  }
  return total;
}

/**
 * Tracks asynchronous smelting sessions (`smelt_loaded` -> `due_for_check` ->
 * `smelt_collected` / `shortfall` / `reconcile_required`) separately from
 * `ProjectManager`'s regular wait specs.
 *
 * Timers ONLY surface `smelt_check_due` events — they never mark delivery complete,
 * never reload feedstock/fuel, and never execute actions after stop/disconnect/revise.
 */
export class SmeltWatchManager {
  readonly #events: SmeltEventLogPort | null;
  readonly #getEpoch: () => number;
  readonly #getState: () => string;
  readonly #getStopLatch: () => StopLatchLike | null | undefined;
  readonly #isClosed: () => boolean;
  readonly #isDisconnecting: () => boolean;
  readonly #hasPendingOwnerDirective: () => boolean;
  readonly #isPlanCurrent: ((planId: string, planRev: number) => boolean) | null;
  readonly #clock: () => number;
  readonly #watches = new Map<string, SmeltWatchRecord>();
  readonly #byLocation = new Map<string, string>();
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
  #seq = 0;

  constructor({
    events = null,
    getEpoch = () => 0,
    getState = () => C.READY,
    getStopLatch = () => null,
    isClosed = () => false,
    isDisconnecting = () => false,
    hasPendingOwnerDirective = () => false,
    isPlanCurrent = undefined,
    clock = Date.now,
  }: SmeltWatchManagerOptions = {}) {
    this.#events = events;
    this.#getEpoch = getEpoch;
    this.#getState = getState;
    this.#getStopLatch = getStopLatch;
    this.#isClosed = isClosed;
    this.#isDisconnecting = isDisconnecting;
    this.#hasPendingOwnerDirective = hasPendingOwnerDirective;
    this.#isPlanCurrent = typeof isPlanCurrent === 'function' ? isPlanCurrent : null;
    this.#clock = clock;
  }

  #stopGeneration(): number {
    return this.#getStopLatch()?.stopGeneration ?? 0;
  }

  #isHalted(): boolean {
    return Boolean(this.#getStopLatch()?.halted);
  }

  #clearTimer(watchId: string): void {
    const timer = this.#timers.get(watchId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#timers.delete(watchId);
    }
  }

  #scheduleTimer(watch: SmeltWatchRecord): void {
    this.#clearTimer(watch.watchId);
    if (watch.phase !== SMELT_PHASES.SMELT_LOADED || watch.dueAt === null) return;
    if (this.#isClosed() || this.#isDisconnecting() || this.#isHalted()) return;
    const delayMs = Math.max(10, Math.min(2_147_483_000, watch.dueAt - this.#clock()));
    const token: SmeltReminderToken = {
      watchId: watch.watchId,
      planId: watch.planId,
      planRev: watch.planRev,
      epoch: watch.epoch,
      stopGeneration: watch.stopGeneration,
    };
    const timer = setTimeout(() => {
      this.#timers.delete(watch.watchId);
      this.deliverReminder(token);
    }, delayMs);
    timer.unref?.();
    this.#timers.set(watch.watchId, timer);
  }

  recordFromReceipt({
    worldKey = 'local',
    jobId = null,
    planId = null,
    planRev = null,
    invocation = null,
    receipt = null,
  }: {
    worldKey?: string;
    jobId?: string | null;
    planId?: string | null;
    planRev?: number | null;
    invocation?: UnknownRecord | null;
    receipt?: UnknownRecord | null;
  }): SmeltWatchRecord | null {
    const inv = asRecord(invocation);
    const params = asRecord(inv?.params);
    const playbook = asString(inv?.playbook) ?? asString(asRecord(receipt?.returned)?.playbook);
    if (playbook !== 'produce') return null;

    const method = asString(params?.method) ?? asString(asRecord(receipt?.returned)?.methodUsed);
    const isAsyncLoad = params?.wait === false;
    const isCollectOnly = params?.collectOnly === true;
    const retObj = asRecord(receipt?.returned);
    const retReason = asString(retObj?.reason);
    const retPhase = asString(retObj?.phase);
    const isSmelt = method === 'smelt' || retReason === 'smelt_loaded' || isCollectOnly || retPhase === 'smelt_collected' || retPhase === 'shortfall' || retPhase === 'reconcile_required';
    if (!isSmelt) return null;
    if (!isAsyncLoad && !isCollectOnly && retReason !== 'smelt_loaded' && retPhase !== 'reconcile_required') return null;

    const now = this.#clock();
    const epoch = this.#getEpoch();
    const stopGeneration = this.#stopGeneration();
    const furnacePos = floorPoint(retObj?.stationPos ?? asRecord(retObj?.reconciliation)?.stationPos ?? params?.stationPos ?? params?.furnacePos ?? params?.pos);
    const dimension = asString(retObj?.dimension) ?? asString(asRecord(retObj?.furnace)?.dimension) ?? 'overworld';
    const outputItem = stripPrefix(retObj?.item ?? params?.output ?? params?.item) || 'unknown_item';
    const inputItem = stripPrefix(retObj?.inputItem ?? params?.input) || null;
    const locKey = furnacePos ? furnaceLocationKey(worldKey, dimension, furnacePos) : null;
    const existingId = locKey ? this.#byLocation.get(locKey) : undefined;
    const existing = existingId ? this.#watches.get(existingId) ?? null : null;

    const isUnknown =
      receipt?.effects === FX.UNKNOWN ||
      classifyReceipt(receipt as ContractActionReceipt).isUnknown ||
      classifyReceipt(retObj as ContractActionReceipt).isUnknown ||
      hasUnconfirmedEvidence(retObj) ||
      retPhase === SMELT_PHASES.RECONCILE_REQUIRED;

    if (isUnknown) {
      const rec = extractReconciliation(retObj, params, isCollectOnly ? 'smelt_collect' : 'smelt_load');
      const pos = furnacePos ?? rec.stationPos ?? existing?.furnacePos ?? { x: 0, y: 0, z: 0 };
      const watchId = existing?.watchId ?? `sw_${++this.#seq}`;
      this.#clearTimer(watchId);
      const targetCount = existing?.targetCount ?? Math.max(1, Math.floor(asNumber(retObj?.targetCount) ?? asNumber(params?.count) ?? 1));
      const collectedCount = existing?.collectedCount ?? 0;
      const watch: SmeltWatchRecord = {
        watchId,
        worldKey,
        dimension: rec.dimension ?? existing?.dimension ?? dimension,
        furnacePos: pos,
        furnaceType: asString(retObj?.furnaceType) ?? existing?.furnaceType ?? 'furnace',
        inputItem: rec.inputItem ?? existing?.inputItem ?? inputItem,
        outputItem: rec.item ?? existing?.outputItem ?? outputItem,
        targetCount,
        collectedCount,
        remaining: Math.max(0, targetCount - collectedCount),
        loadedInput: existing?.loadedInput ?? 0,
        fuelUnits: existing?.fuelUnits ?? 0,
        cookTicks: existing?.cookTicks ?? 200,
        dueAt: null,
        phase: SMELT_PHASES.RECONCILE_REQUIRED,
        objectiveComplete: false,
        shortfallReason: asString(retObj?.reason) ?? 'unconfirmed_effect',
        stillSmelting: false,
        furnaceSnapshot: asRecord(retObj?.furnace) ? structuredClone(asRecord(retObj?.furnace)!) : (existing?.furnaceSnapshot ?? null),
        reconciliation: rec,
        planId: planId ?? existing?.planId ?? null,
        planRev: planRev ?? existing?.planRev ?? null,
        jobId: jobId ?? existing?.jobId ?? null,
        epoch,
        stopGeneration,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        dueTriggeredAt: existing?.dueTriggeredAt ?? null,
        dueEventSeq: existing?.dueEventSeq ?? null,
      };
      this.#watches.set(watchId, watch);
      this.#byLocation.set(furnaceLocationKey(worldKey, watch.dimension, pos), watchId);
      return structuredClone(watch);
    }

    if (!furnacePos) return null;

    if (isAsyncSmeltLoadedReceipt(retObj, receipt as { state?: string; error?: unknown; effects?: string }, playbook, params)) {
      const targetCount = Math.max(1, Math.floor(asNumber(retObj?.targetCount) ?? asNumber(params?.count) ?? 1));
      const collectedNow = extractCollectedDelta(retObj, outputItem);
      const remaining = Math.max(0, asNumber(retObj?.remaining) ?? (targetCount - collectedNow));
      const expectedReadyMs = Math.max(1000, Math.floor(asNumber(retObj?.expectedReadyMs) ?? Math.max(1000, remaining * 10_000)));
      const watchId = existing && existing.phase !== SMELT_PHASES.SMELT_COLLECTED && existing.phase !== SMELT_PHASES.CANCELLED
        ? existing.watchId
        : `sw_${++this.#seq}`;
      const watch: SmeltWatchRecord = {
        watchId,
        worldKey,
        dimension,
        furnacePos,
        furnaceType: asString(retObj?.furnaceType) ?? 'furnace',
        inputItem,
        outputItem,
        targetCount,
        collectedCount: collectedNow,
        remaining,
        loadedInput: Math.max(0, Math.floor(asNumber(retObj?.loadedInput) ?? remaining)),
        fuelUnits: Math.max(0, asNumber(retObj?.fuelUnits) ?? 0),
        cookTicks: Math.max(1, Math.floor(asNumber(retObj?.cookTicks) ?? 200)),
        dueAt: now + expectedReadyMs,
        phase: SMELT_PHASES.SMELT_LOADED,
        objectiveComplete: false,
        shortfallReason: null,
        stillSmelting: true,
        furnaceSnapshot: null,
        reconciliation: null,
        planId,
        planRev,
        jobId,
        epoch,
        stopGeneration,
        createdAt: now,
        updatedAt: now,
        dueTriggeredAt: null,
        dueEventSeq: null,
      };
      this.#watches.set(watchId, watch);
      this.#byLocation.set(locKey!, watchId);
      this.#scheduleTimer(watch);
      return structuredClone(watch);
    }

    if (isCollectOnly) {
      const watchId = existing?.watchId ?? `sw_${++this.#seq}`;
      this.#clearTimer(watchId);
      const targetCount = existing?.targetCount ?? Math.max(1, Math.floor(asNumber(params?.count) ?? 1));
      const deltaCollected = extractCollectedDelta(retObj, existing?.outputItem ?? outputItem);
      const totalCollected = Math.min(targetCount, (existing?.collectedCount ?? 0) + deltaCollected);
      const remaining = Math.max(0, targetCount - totalCollected);
      const stillSmelting = retObj?.stillSmelting === true && remaining > 0;
      const expectedReadyMs = asNumber(retObj?.expectedReadyMs);
      const nextPhase: SmeltWatchPhase = remaining === 0
        ? SMELT_PHASES.SMELT_COLLECTED
        : (stillSmelting && expectedReadyMs !== undefined && expectedReadyMs > 0
            ? SMELT_PHASES.SMELT_LOADED
            : SMELT_PHASES.SHORTFALL);
      const watch: SmeltWatchRecord = {
        watchId,
        worldKey,
        dimension: existing?.dimension ?? dimension,
        furnacePos,
        furnaceType: asString(asRecord(retObj?.furnace)?.furnaceType) ?? existing?.furnaceType ?? 'furnace',
        inputItem: existing?.inputItem ?? inputItem,
        outputItem: existing?.outputItem ?? outputItem,
        targetCount,
        collectedCount: totalCollected,
        remaining,
        loadedInput: asNumber(asRecord(retObj?.furnace)?.inputCount) ?? existing?.loadedInput ?? 0,
        fuelUnits: asNumber(asRecord(retObj?.furnace)?.fuelUnits) ?? existing?.fuelUnits ?? 0,
        cookTicks: asNumber(asRecord(retObj?.furnace)?.cookTicks) ?? existing?.cookTicks ?? 200,
        dueAt: nextPhase === SMELT_PHASES.SMELT_LOADED && expectedReadyMs ? now + Math.max(1000, Math.floor(expectedReadyMs)) : null,
        phase: nextPhase,
        objectiveComplete: remaining === 0,
        shortfallReason: remaining === 0 ? null : (retReason ?? 'shortfall'),
        stillSmelting,
        furnaceSnapshot: asRecord(retObj?.furnace) ? structuredClone(asRecord(retObj?.furnace)!) : null,
        reconciliation: null,
        planId: planId ?? existing?.planId ?? null,
        planRev: planRev ?? existing?.planRev ?? null,
        jobId: jobId ?? existing?.jobId ?? null,
        epoch,
        stopGeneration,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        dueTriggeredAt: nextPhase === SMELT_PHASES.SMELT_LOADED ? null : (existing?.dueTriggeredAt ?? null),
        dueEventSeq: nextPhase === SMELT_PHASES.SMELT_LOADED ? null : (existing?.dueEventSeq ?? null),
      };
      this.#watches.set(watchId, watch);
      this.#byLocation.set(furnaceLocationKey(worldKey, watch.dimension, furnacePos), watchId);
      if (nextPhase === SMELT_PHASES.SMELT_LOADED) this.#scheduleTimer(watch);
      return structuredClone(watch);
    }

    return null;
  }

  deliverReminder(token: SmeltReminderToken): SmeltReminderResult {
    const now = token.now ?? this.#clock();
    if (this.#isClosed() || this.#isDisconnecting() || this.#getState() !== C.READY) {
      return { accepted: false, reason: 'not_ready' };
    }
    if (this.#isHalted()) return { accepted: false, reason: 'halted' };
    if (this.#hasPendingOwnerDirective()) return { accepted: false, reason: 'owner_directive_pending' };

    const watch = this.#watches.get(token.watchId);
    if (!watch) return { accepted: false, reason: 'unknown_watch' };
    if (watch.phase === SMELT_PHASES.SMELT_COLLECTED) {
      return { accepted: false, reason: 'already_collected', watch: structuredClone(watch) };
    }
    if (watch.phase === SMELT_PHASES.RECONCILE_REQUIRED) {
      return { accepted: false, reason: 'reconcile_required', watch: structuredClone(watch) };
    }
    if (watch.phase === SMELT_PHASES.CANCELLED || watch.suppressed === true) {
      return { accepted: false, reason: 'watch_cancelled', watch: structuredClone(watch) };
    }

    const currentEpoch = this.#getEpoch();
    const currentStopGen = this.#stopGeneration();
    if (watch.epoch !== currentEpoch || (token.epoch !== undefined && token.epoch !== currentEpoch)) {
      this.#clearTimer(watch.watchId);
      watch.phase = SMELT_PHASES.CANCELLED;
      watch.suppressed = true;
      watch.dueAt = null;
      watch.updatedAt = now;
      return { accepted: false, reason: 'stale_epoch', watch: structuredClone(watch) };
    }
    if (watch.stopGeneration !== currentStopGen || (token.stopGeneration !== undefined && token.stopGeneration !== currentStopGen)) {
      this.#clearTimer(watch.watchId);
      watch.phase = SMELT_PHASES.CANCELLED;
      watch.suppressed = true;
      watch.dueAt = null;
      watch.updatedAt = now;
      return { accepted: false, reason: 'stale_stop_generation', watch: structuredClone(watch) };
    }
    if (
      (token.planId !== undefined && token.planId !== watch.planId) ||
      (token.planRev !== undefined && token.planRev !== watch.planRev) ||
      (watch.planId && watch.planRev !== null && this.#isPlanCurrent && !this.#isPlanCurrent(watch.planId, watch.planRev))
    ) {
      this.#clearTimer(watch.watchId);
      watch.phase = SMELT_PHASES.CANCELLED;
      watch.suppressed = true;
      watch.dueAt = null;
      watch.updatedAt = now;
      return { accepted: false, reason: 'stale_plan_rev', watch: structuredClone(watch) };
    }
    if (watch.phase === SMELT_PHASES.DUE_FOR_CHECK || watch.dueEventSeq !== null) {
      return { accepted: false, reason: 'duplicate_reminder', watch: structuredClone(watch) };
    }
    if (watch.phase !== SMELT_PHASES.SMELT_LOADED) {
      return { accepted: false, reason: 'watch_not_waiting', watch: structuredClone(watch) };
    }
    if (watch.dueAt === null || now < watch.dueAt) {
      return { accepted: false, reason: 'not_due_yet', watch: structuredClone(watch) };
    }

    this.#clearTimer(watch.watchId);
    watch.phase = SMELT_PHASES.DUE_FOR_CHECK;
    watch.dueTriggeredAt = now;
    watch.updatedAt = now;
    let ev: DaemonEventRecord | null = null;
    if (this.#events) {
      ev = this.#events.append('smelt_check_due', {
        watch_id: watch.watchId,
        phase: SMELT_PHASES.DUE_FOR_CHECK,
        worldKey: watch.worldKey,
        dimension: watch.dimension,
        furnace_pos: { ...watch.furnacePos },
        furnace_type: watch.furnaceType,
        item: watch.outputItem,
        ...(watch.inputItem ? { input_item: watch.inputItem } : {}),
        target_count: watch.targetCount,
        confirmed_collected: watch.collectedCount,
        remaining: watch.remaining,
        loaded_input: watch.loadedInput,
        due_at: watch.dueAt,
        epoch: watch.epoch,
        stop_generation: watch.stopGeneration,
        action_required: 'check_furnace',
        objective_complete: false,
        ...(watch.planId ? { plan_id: watch.planId, plan_rev: watch.planRev } : {}),
      });
      watch.dueEventSeq = ev.seq;
    }
    return { accepted: true, watch: structuredClone(watch), event: ev };
  }

  evaluateDueWatches(now: number = this.#clock()): number {
    if (this.#isClosed() || this.#isDisconnecting() || this.#getState() !== C.READY) return 0;
    if (this.#isHalted() || this.#hasPendingOwnerDirective()) return 0;

    let triggered = 0;
    for (const watch of this.#watches.values()) {
      if (watch.phase !== SMELT_PHASES.SMELT_LOADED) continue;
      const res = this.deliverReminder({
        watchId: watch.watchId,
        planId: watch.planId,
        planRev: watch.planRev,
        epoch: watch.epoch,
        stopGeneration: watch.stopGeneration,
        now,
      });
      if (res.accepted) triggered += 1;
    }
    return triggered;
  }

  findBlockingWatchForStep(
    invocation: UnknownRecord | null | undefined,
    slotSnapshot: unknown,
    worldKey?: string,
  ): SmeltStepDependencyBlock | null {
    const inv = asRecord(invocation);
    if (!inv) return null;
    const params = asRecord(inv.params);
    if (inv.playbook === 'produce' && params?.collectOnly === true) return null;

    const currentEpoch = this.#getEpoch();
    const currentStopGen = this.#stopGeneration();
    for (const watch of this.#watches.values()) {
      if (!ACTIVE_WATCH_PHASES.has(watch.phase) || watch.remaining <= 0) continue;
      if (worldKey && watch.worldKey !== worldKey) continue;
      if (watch.epoch !== currentEpoch || watch.stopGeneration !== currentStopGen) continue;
      if (watch.phase !== SMELT_PHASES.RECONCILE_REQUIRED) {
        if (watch.suppressed === true) continue;
        if (watch.planId && watch.planRev !== null && this.#isPlanCurrent && !this.#isPlanCurrent(watch.planId, watch.planRev)) {
          continue;
        }
      }
      const required = requiredCountForStep(inv, watch.outputItem);
      if (required <= 0) continue;
      const owned = countOwnedFromSlotSnapshot(slotSnapshot, watch.outputItem, currentEpoch);
      if (owned === null || owned < required) {
        return {
          watch: structuredClone(watch),
          item: watch.outputItem,
          required,
          owned: owned ?? 0,
          remaining: watch.remaining,
          phase: watch.phase,
        };
      }
    }
    return null;
  }

  listWatches(worldKey?: string): SmeltWatchRecord[] {
    const out: SmeltWatchRecord[] = [];
    for (const watch of this.#watches.values()) {
      if (worldKey && watch.worldKey !== worldKey) continue;
      out.push(structuredClone(watch));
    }
    return out;
  }

  onPlanAppended(planId: string, prevRev: number, nextRev: number): void {
    const now = this.#clock();
    for (const watch of this.#watches.values()) {
      if (watch.planId !== planId || watch.planRev !== prevRev) continue;
      if (watch.suppressed === true || !ACTIVE_WATCH_PHASES.has(watch.phase)) continue;
      watch.planRev = nextRev;
      watch.updatedAt = now;
      if (watch.phase === SMELT_PHASES.SMELT_LOADED && watch.dueAt !== null) {
        this.#clearTimer(watch.watchId);
        this.#scheduleTimer(watch);
      }
    }
  }

  findActiveWatchForCollect(
    invocation: UnknownRecord | null | undefined,
    worldKey?: string,
  ): SmeltWatchRecord | null {
    const inv = asRecord(invocation);
    const params = asRecord(inv?.params);
    if (!inv || inv.playbook !== 'produce' || params?.collectOnly !== true) return null;
    const rawPos = params.furnacePos;
    const furnacePos = isValidPoint(rawPos)
      ? { x: Math.floor(rawPos.x), y: Math.floor(rawPos.y), z: Math.floor(rawPos.z) }
      : null;
    const rawItem = asString(params.item);
    const item = rawItem ? rawItem.replace(/^minecraft:/, '').trim() : '';
    const currentEpoch = this.#getEpoch();
    const currentStopGen = this.#stopGeneration();
    for (const watch of this.#watches.values()) {
      if (!ACTIVE_WATCH_PHASES.has(watch.phase) || watch.remaining <= 0) continue;
      if (worldKey && watch.worldKey !== worldKey) continue;
      if (watch.epoch !== currentEpoch || watch.stopGeneration !== currentStopGen) continue;
      if (watch.suppressed === true) continue;
      if (furnacePos && (watch.furnacePos.x !== furnacePos.x || watch.furnacePos.y !== furnacePos.y || watch.furnacePos.z !== furnacePos.z)) {
        continue;
      }
      if (item && watch.outputItem !== item && watch.inputItem !== item) continue;
      return structuredClone(watch);
    }
    return null;
  }

  onStop(_reason: string, stopGeneration: number): void {
    const now = this.#clock();
    for (const watch of this.#watches.values()) {
      this.#clearTimer(watch.watchId);
      if (watch.phase === SMELT_PHASES.SMELT_COLLECTED || watch.phase === SMELT_PHASES.CANCELLED) continue;
      watch.dueAt = null;
      watch.suppressed = true;
      watch.updatedAt = now;
      if (watch.phase !== SMELT_PHASES.RECONCILE_REQUIRED) {
        watch.phase = SMELT_PHASES.CANCELLED;
        watch.shortfallReason = watch.shortfallReason ?? `stopped_gen_${stopGeneration}`;
      }
    }
  }

  onDisconnect(_nextEpoch: number): void {
    const now = this.#clock();
    for (const watch of this.#watches.values()) {
      this.#clearTimer(watch.watchId);
      if (watch.phase === SMELT_PHASES.SMELT_COLLECTED || watch.phase === SMELT_PHASES.CANCELLED) continue;
      watch.dueAt = null;
      watch.suppressed = true;
      watch.updatedAt = now;
      if (watch.phase !== SMELT_PHASES.RECONCILE_REQUIRED) {
        watch.phase = SMELT_PHASES.CANCELLED;
        watch.shortfallReason = watch.shortfallReason ?? 'disconnected';
      }
    }
  }

  onPlanCancelled(planId: string): void {
    const now = this.#clock();
    for (const watch of this.#watches.values()) {
      if (watch.planId !== planId) continue;
      this.#clearTimer(watch.watchId);
      if (watch.phase === SMELT_PHASES.SMELT_COLLECTED || watch.phase === SMELT_PHASES.CANCELLED) continue;
      watch.dueAt = null;
      watch.suppressed = true;
      watch.updatedAt = now;
      if (watch.phase !== SMELT_PHASES.RECONCILE_REQUIRED) {
        watch.phase = SMELT_PHASES.CANCELLED;
        watch.shortfallReason = watch.shortfallReason ?? 'plan_cancelled';
      }
    }
  }

  onPlanRevised(planId: string, newRev: number): void {
    const now = this.#clock();
    for (const watch of this.#watches.values()) {
      if (watch.planId !== planId || watch.planRev === newRev) continue;
      this.#clearTimer(watch.watchId);
      if (watch.phase === SMELT_PHASES.SMELT_COLLECTED || watch.phase === SMELT_PHASES.CANCELLED) continue;
      watch.dueAt = null;
      watch.suppressed = true;
      watch.updatedAt = now;
      if (watch.phase !== SMELT_PHASES.RECONCILE_REQUIRED) {
        watch.phase = SMELT_PHASES.CANCELLED;
        watch.shortfallReason = watch.shortfallReason ?? 'plan_revised';
      }
    }
  }

  close(): void {
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
  }
}
