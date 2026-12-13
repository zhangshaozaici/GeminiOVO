import { ERROR_CODES as E } from '../../contracts/index.js';
import { deriveOperationContext, type MutationRecord } from '../action-txn.js';
import { Goals, NavigationEngine, TerrainView, WorldGeometry, type EngineHostLike } from '../navigation/index.js';
import type { GoalLeash, GoalSet, GoalSetSpec, NavGoal } from '../navigation/goals.js';
import type { ExecutorBotLike, ExecutorContextLike } from '../navigation/executor.js';
import type { McDataLike as NavMcDataLike, TerrainViewLike as NavTerrainViewLike } from '../navigation/types.js';
import { runSelectedVitalExit, type VitalExitGoalLike, type VitalExitOperationLike } from '../reflex/vital-exit-runner.js';
import { check, dispatchInput, error, interrupted } from '../world/driver-helpers.js';
import type { CellFenceArg, MineflayerDriverHost, Vec3Like } from '../driver-types.js';
import type { DispatchContextLike } from '../world/types.js';
import {
  asNumber,
  asRecord,
  type BlockLike,
  type OperationContextLike,
  type UnknownRecord,
} from '../protocol/types.js';

export type DriverTerrainView = TerrainView;

export interface DriverNavHostTarget extends MineflayerDriverHost {
  rawView: TerrainView | null;
  placementView: TerrainView | null;
  view: TerrainView | null;
  readonly _sharedSubchunkCache: unknown;
  readonly windowTransport: {
    syncPlayerInventory(op: OperationContextLike, ready?: (() => boolean) | null, timeoutMs?: number): Promise<void>;
    inventoryWaitMs(op: OperationContextLike, maximum?: number): number;
  };
  readonly digAndPlace: {
    miningChoice(block: BlockLike | null | undefined, ctx: { bot?: unknown }, opts?: UnknownRecord): { costMs: number };
    cutBlock(block: BlockLike, pos: Vec3Like, op: OperationContextLike, authorize: (p: Vec3Like) => void, verifier: unknown, opts?: UnknownRecord): Promise<unknown>;
  };
  isNavBlockedCell(k: string, opts?: CellFenceArg): boolean;
  isWriteFencedCell(k: string, opts?: CellFenceArg): boolean;
  hasActiveNavFences(opts?: { includePrepared?: boolean; ignorePreparedPacket?: unknown }): boolean;
  harvestToolPolicy(raw: BlockLike | null | undefined, bot?: unknown): { requireHarvestTool: boolean; harvestToolNames: Set<string> | null };
  _resolveExcludedDropPositions(): Array<{ id: number; x: number; y: number; z: number; pos: Vec3Like }>;
  _navigationTerrain(opts?: { ignorePreparedPacket?: unknown }): TerrainView;
  _navigationTimingCtx(ctx?: UnknownRecord): UnknownRecord & { stopGeneration: number };
  _navigationHost(op: OperationContextLike, opts?: { readOnly?: boolean }): EngineHostLike;
}

function dispatchOp<R>(op: OperationContextLike, send: () => R): R {
  if (typeof op.guard !== 'function') throw new TypeError('ctx.guard is not a function');
  return dispatchInput(op as OperationContextLike & DispatchContextLike, send);
}

export function driverRawTerrain(driver: DriverNavHostTarget): TerrainView {
  return driver.rawView ??= new TerrainView(driver, driver.data as NavMcDataLike, {
    isCellUncertain: false,
    isNavBlocked: false,
    isWriteFenced: false,
    subchunkCache: driver._sharedSubchunkCache as ConstructorParameters<typeof TerrainView>[2] extends infer O ? O extends { subchunkCache?: infer C } ? C : never : never,
  });
}

export function driverPlacementTerrain(driver: DriverNavHostTarget): TerrainView {
  return driver.placementView ??= new TerrainView(driver, driver.data as NavMcDataLike, {
    isNavBlocked: (k: string) => driver.isNavBlockedCell(k, { includePrepared: false }),
    isWriteFenced: (k: string) => driver.isWriteFencedCell(k, { includePrepared: false }),
    isCellUncertain: (k: string) => driver.isNavBlockedCell(k, { includePrepared: false }),
    hasActiveNavFences: () => driver.hasActiveNavFences({ includePrepared: false }),
    subchunkCache: driver._sharedSubchunkCache as ConstructorParameters<typeof TerrainView>[2] extends infer O ? O extends { subchunkCache?: infer C } ? C : never : never,
  });
}

export function driverNavigationTerrain(
  driver: DriverNavHostTarget,
  { ignorePreparedPacket = null }: { ignorePreparedPacket?: unknown } = {},
): TerrainView {
  const cache = driver._sharedSubchunkCache as ConstructorParameters<typeof TerrainView>[2] extends infer O ? O extends { subchunkCache?: infer C } ? C : never : never;
  if (ignorePreparedPacket == null) {
    return driver.view ??= new TerrainView(driver, driver.data as NavMcDataLike, {
      isNavBlocked: (k: string) => driver.isNavBlockedCell(k),
      isWriteFenced: (k: string) => driver.isWriteFencedCell(k),
      isCellUncertain: (k: string) => driver.isNavBlockedCell(k),
      hasActiveNavFences: () => driver.hasActiveNavFences(),
      subchunkCache: cache,
    });
  }
  return new TerrainView(driver, driver.data as NavMcDataLike, {
    isNavBlocked: (k: string) => driver.isNavBlockedCell(k, { ignorePreparedPacket }),
    isWriteFenced: (k: string) => driver.isWriteFencedCell(k, { ignorePreparedPacket }),
    isCellUncertain: (k: string) => driver.isNavBlockedCell(k, { ignorePreparedPacket }),
    hasActiveNavFences: () => driver.hasActiveNavFences({ ignorePreparedPacket }),
    subchunkCache: cache,
  });
}

export function driverWorkPose(driver: MineflayerDriverHost) {
  const terrain = typeof driver.terrain === 'function' ? driver.terrain() : null;
  return WorldGeometry.pose(driver.bot.entity, { terrain });
}

export function driverGeometry(driver: MineflayerDriverHost, terrain: NavTerrainViewLike = driver.terrain()) {
  return new WorldGeometry(terrain);
}

export function navigationTimingCtx(driver: MineflayerDriverHost, ctx: UnknownRecord = {}) {
  const stopGeneration = asNumber(ctx.stopGeneration) ?? driver.stopGeneration;
  const nowPerf = performance.now();
  const deadlineVal = asNumber(ctx.deadline);
  const timeoutVal = asNumber(ctx.timeoutMs);
  const baseDeadlineVal = asNumber(ctx.deadlineMs);
  const wallRem = deadlineVal != null ? Math.max(0, deadlineVal - Date.now()) : Infinity;
  const timeoutRem = timeoutVal != null ? Math.max(0, timeoutVal) : Infinity;
  const baseDeadlineMs = baseDeadlineVal != null ? baseDeadlineVal : Infinity;
  const deadlineMs = Math.min(baseDeadlineMs, nowPerf + Math.min(wallRem, timeoutRem));
  return {
    stopGeneration,
    ...(Number.isFinite(deadlineMs) && { deadlineMs }),
    ...(timeoutVal != null && { timeoutMs: timeoutVal }),
    ...(Boolean(ctx.onSearch) && { onSearch: ctx.onSearch }),
    ...(Boolean(ctx.onPlanningSlice) && { onPlanningSlice: ctx.onPlanningSlice }),
    ...(Boolean(ctx.recordPhase) && { recordPhase: ctx.recordPhase }),
    ...(Boolean(ctx.markFirstInput) && { markFirstInput: ctx.markFirstInput }),
  };
}

export function navigateDriver(driver: DriverNavHostTarget, goal: unknown, spec: unknown, ctx: OperationContextLike = {}) {
  return driver.operation(ctx, (op) => {
    const goalRec = asRecord(goal);
    const rawLeash = ctx.leash ?? (op.isReflex && goalRec?.kind === 'retreat' ? driver.activeLeash(op.bot) : null);
    const navGoal = goal as GoalSet | GoalSetSpec | NavGoal;
    const hasLeash = Boolean(rawLeash && typeof rawLeash === 'object' && 'pos' in rawLeash && 'radius' in rawLeash);
    return driver.runNavigation(hasLeash ? Goals.withLeash(navGoal, rawLeash as GoalLeash) : navGoal, spec, deriveOperationContext(op, driver._navigationTimingCtx(ctx)));
  });
}

export function navigateDriverShortStep(driver: DriverNavHostTarget, goal: unknown, spec: UnknownRecord | undefined, ctx: OperationContextLike = {}) {
  return driver.operation(ctx, (op) => {
    const derived = deriveOperationContext(op, driver._navigationTimingCtx(ctx));
    const rawMut = derived.mutationRecord;
    const mutationRecord = rawMut && typeof (rawMut as Partial<MutationRecord>).markInput === 'function'
      ? (rawMut as MutationRecord)
      : undefined;
    return new NavigationEngine(driver._navigationHost(op)).shortStep(
      goal as GoalSet | GoalSetSpec | NavGoal,
      spec,
      { ...derived, mutationRecord },
    );
  });
}

export function createDriverNavigationHost(
  driver: DriverNavHostTarget,
  op: OperationContextLike,
  { readOnly = false }: { readOnly?: boolean } = {},
): EngineHostLike {
  const bot = op.bot ?? driver.bot;
  const port = driver.navigationPort ?? driver;
  if (!readOnly) driver._wrapBotGenericPlace(bot);
  const denyWrite = () => { throw error(E.POLICY_DENIED, 'Read-only navigation probe cannot perform physical writes.'); };
  const waitFn = typeof op.wait === 'function' ? (op.wait as <T>(p: Promise<T> | T) => Promise<T>) : ((p: unknown) => Promise.resolve(p));
  return {
    bot: bot as ExecutorBotLike,
    body: driver,
    terrain: driver._navigationTerrain(),
    terrainForPrepared: (packet: unknown) => driver._navigationTerrain({ ignorePreparedPacket: packet }),
    verifier: driver.verifier,
    actionTxn: driver.actionTxn,
    memory: driver.session?.navigationMemory ?? undefined,
    worldProfile: driver.navigationPort?.profile ?? driver.profile.name,
    blockPolicy: port.blockPolicy,
    dimension: () => bot.game?.dimension ?? 'overworld',
    rawBlock: (p: Vec3Like) => driver.rawBlock(p),
    isCellUncertain: (k: string) => driver.isNavBlockedCell(k),
    isNavBlocked: (k: string) => driver.isNavBlockedCell(k),
    isWriteFenced: (k: string) => driver.isWriteFencedCell(k),
    excludedDrops: () => driver._resolveExcludedDropPositions(),
    now: () => performance.now(),
    miningCost: (pos: Vec3Like, medium: unknown) => {
      const raw = driver.rawBlock(pos);
      const policy = driver.harvestToolPolicy(raw, bot);
      return driver.digAndPlace.miningChoice(raw, { bot: driver.bot }, { medium, ...policy }).costMs;
    },
    refreshScaffolds: readOnly ? undefined : async (rawCtx: unknown) => {
      const ctx = rawCtx as OperationContextLike;
      if (!driver.ledger.inventoryStateStale || !bot._syncWindow) return false;
      await driver.windowTransport.syncPlayerInventory(ctx, () => !driver.ledger.inventoryStateStale, driver.windowTransport.inventoryWaitMs(ctx, 800));
      ctx.guard?.();
      return true;
    },
    aim: readOnly ? denyWrite : (p: Vec3Like) => waitFn(bot.lookAt?.(p, true)) as Promise<void>,
    cut: readOnly ? denyWrite : (rawBlock: unknown, pos: Vec3Like, authorize: (p: Vec3Like) => void, ctx: ExecutorContextLike) => {
      const block = rawBlock as BlockLike;
      const policy = driver.harvestToolPolicy(block, bot);
      return driver.digAndPlace.cutBlock(block, pos, deriveOperationContext(op, { ...ctx }), authorize, driver.verifier, policy);
    },
    useDoor: readOnly ? denyWrite : (pos: Vec3Like, hit: unknown, ctx: ExecutorContextLike) => {
      const sent: unknown = dispatchOp(deriveOperationContext(op, { ...ctx }), () => driver.useInput(bot, pos, hit as UnknownRecord));
      if (sent !== false) op._mutated = true;
      return Promise.resolve(sent);
    },
  };
}

export async function runDriverNavigation(
  driver: DriverNavHostTarget,
  goal: unknown,
  spec: unknown,
  op: OperationContextLike,
): Promise<UnknownRecord> {
  const host = driver._navigationHost(op, { readOnly: false });
  const goalRec = asRecord(goal);
  const result = await (goalRec?.escape && goalRec?.vitalPlan
    ? runSelectedVitalExit(driver, host, goal as VitalExitGoalLike, asRecord(spec), op as VitalExitOperationLike)
    : new NavigationEngine(host).run(goal as GoalSet | GoalSetSpec | NavGoal, spec as UnknownRecord | undefined, op)) as UnknownRecord;
  const recordNavTiming = op.recordNavigationTiming as ((timing: unknown) => void) | undefined;
  recordNavTiming?.(result.timing);
  return result;
}

export function probeDriverNavigation(
  driver: DriverNavHostTarget,
  goalSet: unknown,
  spec: UnknownRecord = {},
  ctx: OperationContextLike = {},
) {
  const s = driver.session;
  const bot = driver.bot;
  if (!s) throw error(E.NOT_CONNECTED, 'No connected bot.');
  const epoch = ctx.epoch ?? driver.epoch;
  const timing = driver._navigationTimingCtx(ctx);
  const { stopGeneration } = timing;
  const signal = AbortSignal.any([driver.controls.signal, ...(ctx.signal ? [ctx.signal] : [])]);
  const guard = () => {
    check(signal);
    ctx.guard?.();
    if (epoch !== driver.epoch || driver.session !== s || !s || s.ended) throw error(E.EPOCH_STALE, 'Body generation changed.');
    if (stopGeneration !== driver.stopGeneration) throw interrupted();
  };
  const readOp: OperationContextLike = { bot, guard, signal, epoch, ...timing };
  return new NavigationEngine(driver._navigationHost(readOp, { readOnly: true })).probe(goalSet as GoalSet | GoalSetSpec | NavGoal, spec, readOp);
}
