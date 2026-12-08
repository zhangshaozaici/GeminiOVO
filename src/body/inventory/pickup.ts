import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX, mergeEffects } from '../../contracts/index.js';
import { deriveOperationContext } from '../action-txn.js';
import { Goals } from '../navigation/goals.js';
import { cell, distance, key, offset, withinPickupBox } from '../navigation/terrain.js';
import { canInventoryFitItem, itemVariantKey, type RegistryDataInput } from './capacity.js';
import { computePickupStepTimeoutMs, canRetryPickupSearchBudget } from './pickup-budget.js';
import { safeDroppedItem, type PlayerSlotEntry } from './player-slots.js';
import {
  asRecord,
  type EntityLike,
  type EventSourceLike,
  type MineflayerBotLike,
  type OperationContextLike,
  type SlotItemLike,
  type TerrainViewLike,
  type UnknownRecord,
  type Vec3Like,
} from '../protocol/types.js';
import {
  clientChannel,
  offClientPacket,
  onClientPacket,
} from '../protocol/protocol-adapter.js';

const DEFAULT_RADIUS = 4.5;
const DEFAULT_PICKUP_DELAY_MS = 500;
const DEFAULT_NUDGE_AFTER_MS = 150;
const DEFAULT_NUDGE_DIST = 0.35;
const DEFAULT_BLOCKED_COOLDOWN_MS = 800;
const DEFAULT_NAV_STEP_TIMEOUT_MS = 3000;
const DEFAULT_COLLECT_INVENTORY_GRACE_MS = 80;
const DEFAULT_SWEEP_TIMEOUT_MS = 3000;

interface DropMeta {
  name: string;
  count: number;
  nbt: unknown;
  variantKey: string | null;
  [key: string]: unknown;
}

type NormalizedItemFilter =
  | { kind: 'fn'; test: (info: DropMeta | null, entity: EntityLike | null) => boolean }
  | { kind: 'set'; names: Set<string> }
  | null;

interface PickupSessionLike {
  bot?: MineflayerBotLike | null;
  excludedDropIds?: Iterable<number>;
  trackedDrops?: Map<number, UnknownRecord>;
  entitySpawnKeys?: Map<number, string>;
  collectEventSeq?: number;
  collectedBySelf?: Map<number, UnknownRecord>;
  collectedByOther?: Map<number, UnknownRecord>;
}

interface PickupLedgerLike {
  count?: (name: string) => number;
  item?: (slot: number) => SlotItemLike | null | undefined;
  snapshotSlots?: (opts?: { includeCrafting?: boolean; includeArmor?: boolean }) => Map<number, PlayerSlotEntry>;
}

interface NavResultLike {
  reached?: boolean;
  reason?: string;
  dispatched?: boolean;
  dispatch?: string;
  effects?: string;
  pendingWrite?: boolean;
  edits?: Record<string, number>;
  [key: string]: unknown;
}

export interface PickupControllerDeps {
  getBot?: () => MineflayerBotLike | null | undefined;
  bot?: MineflayerBotLike | null;
  getSession?: () => PickupSessionLike | null | undefined;
  session?: PickupSessionLike | null;
  getLedger?: () => PickupLedgerLike | null | undefined;
  ledger?: PickupLedgerLike | null;
  getData?: () => RegistryDataInput;
  data?: RegistryDataInput;
  getTerrain?: () => TerrainViewLike | null | undefined;
  terrain?: TerrainViewLike | (() => TerrainViewLike | null | undefined) | null;
  eventEmitter?: EventSourceLike | null;
  emitter?: EventSourceLike | null;
  getEpoch?: () => number;
  epoch?: number;
  getDimension?: () => string | null | undefined;
  getAuthoritativeCount?: (name: string) => number;
  getSlotSnapshot?: () => Map<number, SlotItemLike> | null;
  runNavigation?: (goal: unknown, spec: UnknownRecord, op: OperationContextLike) => Promise<NavResultLike | null | undefined>;
  waitForCondition?: (op: { guard: () => void; signal: AbortSignal }, checkFn: () => boolean, timeoutMs: number, events: ReadonlyArray<readonly [unknown, string]>) => Promise<boolean>;
  clock?: () => number;
  pickupDelayMs?: number;
  nudgeAfterMs?: number;
  nudgeDist?: number;
  blockedCooldownMs?: number;
  navStepTimeoutMs?: number;
  collectInventoryGraceMs?: number;
  [key: string]: unknown;
}

export interface PickupOptions {
  entityId?: number | null;
  idle?: boolean;
  signal?: AbortSignal | null;
  excludeIds?: Iterable<number>;
  ignoreDropIds?: Set<number>;
  pickupDelayMs?: number;
  nudgeAfterMs?: number;
  nudgeDist?: number;
  blockedCooldownMs?: number;
  navStepTimeoutMs?: number;
  collectInventoryGraceMs?: number;
  maxInBoxWaitMs?: number;
  waitForSpawnMs?: number;
  deadline?: number;
  timeoutMs?: number;
  radius?: number;
  origin?: Vec3Like | null;
  items?: string | string[] | Set<string> | ((info: DropMeta | null, entity: EntityLike | null) => boolean) | null;
  drops?: string | string[] | Set<string> | ((info: DropMeta | null, entity: EntityLike | null) => boolean) | null;
  filter?: string | string[] | Set<string> | ((info: DropMeta | null, entity: EntityLike | null) => boolean) | null;
  variantKey?: string | null;
  recoverDrops?: boolean;
  routeSpec?: { mode?: string; maxBreak?: number; maxPlace?: number; [key: string]: unknown } | null;
  [key: string]: unknown;
}

interface ResolvedPickupContext {
  bot: MineflayerBotLike | null;
  session: PickupSessionLike | null;
  ledger: PickupLedgerLike | null;
  data: RegistryDataInput;
  terrain: TerrainViewLike | null;
  eventEmitter: EventSourceLike | null;
  getEpoch: () => number;
  getDimension: () => string | null;
  getAuthoritativeCount: (name: string) => number;
  getSlotSnapshot: (() => Map<number, SlotItemLike> | null) | null;
  runNavigation: ((goal: unknown, spec: UnknownRecord, op: OperationContextLike) => Promise<NavResultLike | null | undefined>) | undefined;
  waitForCondition: ((op: { guard: () => void; signal: AbortSignal }, checkFn: () => boolean, timeoutMs: number, events: ReadonlyArray<readonly [unknown, string]>) => Promise<boolean>) | null;
  clock: () => number;
  pickupDelayMs: number;
  nudgeAfterMs: number;
  nudgeDist: number;
  blockedCooldownMs: number;
  navStepTimeoutMs: number;
  collectInventoryGraceMs: number;
}

interface WatchedTarget {
  ref: EntityLike;
  uuid: string | null;
  spawnKey: string | null;
  destroyed: boolean;
  reused: boolean;
  meta: DropMeta | null;
  lastPos: { x: number; y: number; z: number };
}

function xyz(p: Vec3Like): { x: number; y: number; z: number } {
  return { x: p.x, y: p.y, z: p.z };
}

/**
 * Projects a falling/airborne dropped item's target position down onto the
 * nearest loaded solid/non-air surface (up to `maxSteps` blocks below) so
 * navigation plans toward where the item will land.
 */
export function projectDropTarget(
  live: EntityLike | null | undefined,
  terrain: TerrainViewLike | null = null,
  { maxSteps = 3 }: { maxSteps?: number } = {},
): { x: number; y: number; z: number } | null {
  if (!live || live.isValid === false || !live.position) return null;
  const p = live.position;
  if (![p.x, p.y, p.z].every(Number.isFinite)) return null;
  if ((live.onGround === false || Math.abs(live.velocity?.y ?? 0) > 0.05) && terrain && typeof terrain.at === 'function') {
    const cx = Math.floor(p.x);
    const cz = Math.floor(p.z);
    let cy = Math.floor(p.y);
    for (let step = 0; step < maxSteps; step++) {
      const below = terrain.at({ x: cx, y: cy - 1, z: cz });
      if (!below?.loaded || !below?.isAir) break;
      cy--;
    }
    return { x: p.x, y: cy, z: p.z };
  }
  return { x: p.x, y: p.y, z: p.z };
}

// A change on the approach, not a revision elsewhere in the same chunk, can reopen a refusal.
export function dropApproachKey(terrain: TerrainViewLike, from: Vec3Like, to: Vec3Like): string {
  const a = cell(from), b = cell(to), steps = Math.max(1, Math.ceil(distance(a, b)));
  const seen = new Set<string>(), state: Array<string | number> = [];
  for (let i = 0; i <= steps; i++) {
    const p = cell({ x: a.x + .5 + (b.x - a.x) * i / steps, y: a.y + .5 + (b.y - a.y) * i / steps, z: a.z + .5 + (b.z - a.z) * i / steps });
    for (const [x, z] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) for (let y = -1; y <= 1; y++) {
      const q = offset(p, x, y, z), k = key(q);
      if (seen.has(k)) continue;
      seen.add(k);
      const block = terrain.at(q);
      state.push(block.fenced ? 'f' : block.stateId ?? block.name ?? '?');
    }
  }
  return `${key(a)}>${key(b)}|${state.join(',')}`;
}

function normalizeItemFilter(raw: unknown): NormalizedItemFilter {
  if (raw == null) return null;
  if (typeof raw === 'function') return { kind: 'fn', test: raw as (info: DropMeta | null, entity: EntityLike | null) => boolean };
  if (typeof raw === 'string') return { kind: 'set', names: new Set([raw]) };
  if (raw instanceof Set) return { kind: 'set', names: new Set([...raw].filter((s): s is string => typeof s === 'string')) };
  if (Array.isArray(raw)) return { kind: 'set', names: new Set(raw.filter((s): s is string => typeof s === 'string')) };
  return null;
}

function matchesFilter(filter: NormalizedItemFilter, info: DropMeta | null, entity: EntityLike | null): boolean {
  if (!filter) return true;
  if (filter.kind === 'fn') return Boolean(filter.test(info, entity));
  return Boolean(info?.name && filter.names.has(info.name));
}

function readDropMeta(
  bot: MineflayerBotLike | null,
  entity: EntityLike | null | undefined,
  session: PickupSessionLike | null,
): DropMeta | null {
  const dropped = safeDroppedItem(bot, entity);
  if (dropped?.name) {
    return {
      name: dropped.name,
      count: dropped.count ?? 1,
      nbt: dropped.nbt ?? null,
      variantKey: itemVariantKey(dropped),
    };
  }
  const tracked = entity?.id != null ? session?.trackedDrops?.get(entity.id) : undefined;
  if (tracked && typeof tracked.item === 'string' && tracked.item) {
    return {
      name: tracked.item,
      count: typeof tracked.count === 'number' ? tracked.count : 1,
      nbt: tracked.nbt ?? null,
      variantKey: typeof tracked.variantKey === 'string' ? tracked.variantKey : tracked.item,
    };
  }
  return null;
}

function sumStorageSlots(
  slotMap: Map<number, SlotItemLike> | null | undefined,
  matchFn: (entry: SlotItemLike) => boolean,
): number {
  if (!(slotMap instanceof Map)) return 0;
  let total = 0;
  for (const [slot, entry] of slotMap) {
    if (slot < 9 || slot > 45) continue;
    if (!entry || entry.state === 'present_unknown' || !entry.name || (entry.count ?? 0) <= 0) continue;
    if (matchFn(entry)) total += entry.count ?? 0;
  }
  return total;
}

function resolveSnapshotMap(
  getSlotSnapshot: (() => Map<number, SlotItemLike> | null) | null,
  ledger: PickupLedgerLike | null,
): Map<number, SlotItemLike> | null {
  if (typeof getSlotSnapshot === 'function') {
    const res = getSlotSnapshot();
    if (res instanceof Map) return res;
  }
  if (typeof ledger?.snapshotSlots === 'function') {
    return ledger.snapshotSlots({ includeCrafting: false, includeArmor: false });
  }
  return null;
}

/**
 * Unified drop pickup controller supporting both single `entityId` pickup
 * (idle pickup, `mc.move({ entityId })`, retry) and bounded radius/item sweeps
 * (`mc.dig({ collect: true })`, gather/tend).
 */
export class PickupController {
  declare deps: PickupControllerDeps;

  constructor(deps: PickupControllerDeps = {}) {
    this.deps = deps;
  }

  #resolveContext(): ResolvedPickupContext {
    const d = this.deps;
    const bot = (typeof d.getBot === 'function' ? d.getBot() : (d.bot ?? d.session?.bot ?? null)) ?? null;
    const session = (typeof d.getSession === 'function' ? d.getSession() : (d.session ?? null)) ?? null;
    const ledger = (typeof d.getLedger === 'function' ? d.getLedger() : (d.ledger ?? null)) ?? null;
    const data = typeof d.getData === 'function' ? d.getData() : (d.data ?? null);
    const terrain = (typeof d.getTerrain === 'function' ? d.getTerrain() : (typeof d.terrain === 'function' ? d.terrain() : (d.terrain ?? null))) ?? null;
    const eventEmitter = d.eventEmitter ?? d.emitter ?? null;
    const getEpoch = typeof d.getEpoch === 'function' ? d.getEpoch : () => d.epoch ?? 0;
    const getDimension = typeof d.getDimension === 'function'
      ? () => d.getDimension!() ?? null
      : () => bot?.game?.dimension ?? null;
    const getAuthoritativeCount = typeof d.getAuthoritativeCount === 'function'
      ? d.getAuthoritativeCount
      : (name: string) => ledger?.count?.(name) ?? 0;
    const getSlotSnapshot = typeof d.getSlotSnapshot === 'function' ? d.getSlotSnapshot : null;
    const runNavigation = d.runNavigation?.bind(d);
    const clock = typeof d.clock === 'function' ? d.clock : () => Date.now();
    return {
      bot,
      session,
      ledger,
      data,
      terrain,
      eventEmitter,
      getEpoch,
      getDimension,
      getAuthoritativeCount,
      getSlotSnapshot,
      runNavigation,
      waitForCondition: d.waitForCondition ?? null,
      clock,
      pickupDelayMs: d.pickupDelayMs ?? DEFAULT_PICKUP_DELAY_MS,
      nudgeAfterMs: d.nudgeAfterMs ?? DEFAULT_NUDGE_AFTER_MS,
      nudgeDist: d.nudgeDist ?? DEFAULT_NUDGE_DIST,
      blockedCooldownMs: d.blockedCooldownMs ?? DEFAULT_BLOCKED_COOLDOWN_MS,
      navStepTimeoutMs: d.navStepTimeoutMs ?? DEFAULT_NAV_STEP_TIMEOUT_MS,
      collectInventoryGraceMs: d.collectInventoryGraceMs ?? DEFAULT_COLLECT_INVENTORY_GRACE_MS,
    };
  }

  async #waitEventDriven(
    ctx: ResolvedPickupContext,
    op: OperationContextLike,
    checkFn: () => boolean,
    timeoutMs: number,
    events: Array<[EventSourceLike | null | undefined, string]>,
  ): Promise<boolean> {
    if (checkFn()) return true;
    if (timeoutMs <= 0) return false;
    if (typeof ctx.waitForCondition === 'function') {
      const waitOp = {
        guard: op?.guard ?? (() => {}),
        signal: op?.signal ?? new AbortController().signal,
      };
      return ctx.waitForCondition(waitOp, checkFn, timeoutMs, events);
    }
    const signal = op?.signal ?? null;
    await new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const unsubs: Array<() => void> = [];
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        for (const off of unsubs) off();
      };
      const done = () => {
        cleanup();
        resolve();
      };
      const onAbort = () => {
        cleanup();
        reject(
          signal?.reason instanceof ContractError
            ? signal.reason
            : new ContractError(E.INTERRUPTED, 'Pickup aborted.')
        );
      };
      const evaluate = () => {
        if (signal?.aborted) onAbort();
        else if (checkFn()) done();
      };
      for (const [emitter, ev] of events) {
        if (!emitter || typeof emitter.on !== 'function' || typeof emitter.off !== 'function') continue;
        emitter.on(ev, evaluate);
        unsubs.push(() => emitter.off?.(ev, evaluate));
      }
      signal?.addEventListener?.('abort', onAbort, { once: true });
      timer = setTimeout(done, timeoutMs);
      if (signal?.aborted) onAbort();
    });
    op?.guard?.();
    return checkFn();
  }

  async pickup(opts: PickupOptions = {}, op: OperationContextLike = {}) {
    const ctx = this.#resolveContext();
    const {
      bot,
      session,
      ledger,
      data,
      terrain,
      eventEmitter,
      getEpoch,
      getDimension,
      getAuthoritativeCount,
      getSlotSnapshot,
      runNavigation,
      clock,
    } = ctx;

    const signal = op?.signal ?? opts.signal ?? null;
    const startEpoch = getEpoch();
    const startDimension = getDimension();
    const guard = () => {
      op?.guard?.();
      if (signal?.aborted) {
        throw signal.reason instanceof ContractError
          ? signal.reason
          : new ContractError(E.INTERRUPTED, 'Pickup aborted.');
      }
      if (getEpoch() !== startEpoch) {
        throw new ContractError(E.EPOCH_STALE, 'Pickup epoch changed.');
      }
      if (startDimension != null && getDimension() !== startDimension) {
        throw new ContractError(E.EPOCH_STALE, 'Pickup dimension changed.');
      }
    };
    guard();

    const botPosNow = () => (bot?.entity?.position ? xyz(bot.entity.position) : null);
    const makeEarlyBlocked = (reason: string, extra: UnknownRecord = {}) => ({
      status: 'blocked',
      reached: false,
      collected: false,
      collectedByOther: false,
      obtained: 0,
      effects: FX.CONFIRMED,
      dispatch: 'notSent',
      wholeCallNotSent: true,
      reason,
      remaining: [],
      pos: botPosNow(),
      ...extra,
    });

    if (!bot?.entity?.position) {
      return makeEarlyBlocked('not_connected');
    }

    let targetId = opts.entityId ?? null;
    const isSingleMode = targetId != null, idle = opts.idle === true;
    const excludeIds = new Set<number>([
      ...(session?.excludedDropIds ?? []),
      ...(opts.excludeIds ?? []),
    ]);

    const pickupDelayMs = opts.pickupDelayMs ?? ctx.pickupDelayMs;
    const nudgeAfterMs = opts.nudgeAfterMs ?? ctx.nudgeAfterMs;
    const nudgeDist = opts.nudgeDist ?? ctx.nudgeDist;
    const blockedCooldownMs = opts.blockedCooldownMs ?? ctx.blockedCooldownMs;
    const navStepTimeoutMs = opts.navStepTimeoutMs ?? ctx.navStepTimeoutMs;
    const collectInventoryGraceMs = opts.collectInventoryGraceMs ?? ctx.collectInventoryGraceMs;
    const maxInBoxWaitMs = opts.maxInBoxWaitMs ?? (pickupDelayMs + 250);
    const waitForSpawnMs = opts.waitForSpawnMs ?? 0;

    const now0 = clock();
    const opDeadline = typeof op?.deadline === 'number' ? op.deadline : Infinity;
    const outerDeadline = Math.min(
      opts.deadline ?? opDeadline,
      now0 + (opts.timeoutMs ?? DEFAULT_SWEEP_TIMEOUT_MS)
    );

    const radius = opts.radius ?? DEFAULT_RADIUS;
    const origin = opts.origin ? xyz(opts.origin) : botPosNow();
    const itemFilter = normalizeItemFilter(opts.items ?? opts.drops ?? opts.filter);
    const variantFilter = opts.variantKey ?? null;

    const watchedTargets = new Map<number, WatchedTarget>();
    const trackedNames = new Set<string>(itemFilter?.kind === 'set' ? itemFilter.names : []);
    const trackedVariants = new Set<string>(variantFilter ? [variantFilter] : []);

    let initialSingleMeta: DropMeta | null = null;
    if (isSingleMode && targetId != null) {
      if (excludeIds.has(targetId)) {
        return makeEarlyBlocked('excluded_drop', { entityId: targetId });
      }
      const live = bot.entities?.[targetId];
      if (!live || live.name !== 'item' || live.isValid === false || !live.position) {
        return makeEarlyBlocked('target_missing', { entityId: targetId });
      }
      initialSingleMeta = readDropMeta(bot, live, session);
      if (initialSingleMeta?.name) {
        trackedNames.add(initialSingleMeta.name);
        if (initialSingleMeta.variantKey && initialSingleMeta.variantKey !== initialSingleMeta.name) {
          trackedVariants.add(initialSingleMeta.variantKey);
        }
        if (ledger && !canInventoryFitItem(ledger, {
          name: initialSingleMeta.name,
          count: initialSingleMeta.count ?? 1,
          nbt: initialSingleMeta.nbt ?? null,
        }, data)) {
          return makeEarlyBlocked('inventory_full', {
            entityId: targetId,
            remaining: [{
              id: targetId,
              item: initialSingleMeta.name,
              count: initialSingleMeta.count ?? 1,
              variantKey: initialSingleMeta.variantKey ?? null,
              pos: xyz(live.position),
            }],
          });
        }
      }
      watchedTargets.set(targetId, {
        ref: live,
        uuid: live.uuid ?? null,
        spawnKey: session?.entitySpawnKeys?.get(targetId) ?? (live.uuid ? `${targetId}:${live.uuid}` : null),
        destroyed: false,
        reused: false,
        meta: initialSingleMeta,
        lastPos: xyz(live.position),
      });
    }

    const beforeSlots = resolveSnapshotMap(getSlotSnapshot, ledger);
    const beforeFallbackCounts = new Map<string, number>();
    for (const name of trackedNames) {
      beforeFallbackCounts.set(name, getAuthoritativeCount(name));
    }

    const slotEntryMatches = (entry: SlotItemLike) => {
      if (!entry?.name) return false;
      if (trackedVariants.size > 0) {
        const vk = itemVariantKey(entry);
        return vk != null && trackedVariants.has(vk);
      }
      if (trackedNames.size > 0) {
        return trackedNames.has(entry.name);
      }
      if (itemFilter) {
        return matchesFilter(itemFilter, { name: entry.name, count: entry.count ?? 1, nbt: entry.nbt, variantKey: itemVariantKey(entry) }, null);
      }
      return true;
    };

    const computeNetObtained = () => {
      const currentSlots = resolveSnapshotMap(getSlotSnapshot, ledger);
      if (beforeSlots && currentSlots) {
        if (trackedNames.size === 0 && trackedVariants.size === 0 && !itemFilter) {
          const beforeAll = sumStorageSlots(beforeSlots, () => true);
          const afterAll = sumStorageSlots(currentSlots, () => true);
          return Math.max(0, afterAll - beforeAll);
        }
        const beforeMatch = sumStorageSlots(beforeSlots, slotEntryMatches);
        const afterMatch = sumStorageSlots(currentSlots, slotEntryMatches);
        return Math.max(0, afterMatch - beforeMatch);
      }
      let gained = 0;
      for (const name of trackedNames) {
        const before = beforeFallbackCounts.get(name) ?? 0;
        gained += Math.max(0, getAuthoritativeCount(name) - before);
      }
      return gained;
    };

    const selfCollectedIds = new Set<number>();
    const otherCollectedIds = new Set<number>();
    let selfCollectAt: number | null = null;
    let woke = false;
    let navDispatched = false;
    let navEffects: string = FX.CONFIRMED;
    let routeEndedAtGoneTarget = false;
    const navEdits: Record<string, number> = { broken: 0, placed: 0 };
    let reached = false;
    let lastNavReason: string | null = null;
    let sawAnyMatch = isSingleMode;
    let quietSince: number | null = null;

    const startCollectEventSeq = session?.collectEventSeq ?? 0;
    const isScopeAlive = () =>
      getEpoch() === startEpoch && (startDimension == null || getDimension() === startDimension);

    const noteTrackedItem = (meta: DropMeta | null) => {
      if (!meta?.name) return;
      trackedNames.add(meta.name);
      if (!beforeFallbackCounts.has(meta.name)) {
        beforeFallbackCounts.set(meta.name, getAuthoritativeCount(meta.name));
      }
      if (meta.variantKey && meta.variantKey !== meta.name) {
        trackedVariants.add(meta.variantKey);
      }
    };

    const markDestroyed = (eid: number) => {
      const w = watchedTargets.get(eid);
      if (w) {
        w.destroyed = true;
        woke = true;
      }
    };

    const onEntityGone = (rawE: unknown) => {
      const e = rawE as EntityLike | null | undefined;
      if (e?.id == null) return;
      const w = watchedTargets.get(e.id);
      if (w && (e === w.ref || !w.uuid || e.uuid === w.uuid)) {
        markDestroyed(e.id);
      }
    };

    const onEntityDestroy = (rawPkt: unknown) => {
      const pkt = asRecord(rawPkt);
      if (!Array.isArray(pkt?.entityIds)) return;
      for (const id of pkt.entityIds) {
        if (typeof id === 'number') markDestroyed(id);
      }
    };

    const onEntitySpawn = (rawE: unknown) => {
      const e = rawE as EntityLike | null | undefined;
      if (e?.id == null) return;
      const w = watchedTargets.get(e.id);
      if (w) {
        if (w.destroyed || e !== w.ref || (w.uuid && e.uuid !== w.uuid)) {
          w.reused = true;
        }
      }
      woke = true;
    };

    const onEntityMoved = (rawE: unknown) => {
      const e = rawE as EntityLike | null | undefined;
      if (e?.id == null) return;
      const w = watchedTargets.get(e.id);
      if (w && !w.reused && e.position) {
        w.lastPos = xyz(e.position);
        woke = true;
        return;
      }
      if (e.name === 'item' || e.objectType === 'Item' || e.type === 'object') {
        woke = true;
      }
    };

    const onCollect = (rawPkt: unknown) => {
      if (!isScopeAlive()) return;
      const pkt = asRecord(rawPkt);
      const eid = typeof pkt?.collectedEntityId === 'number' ? pkt.collectedEntityId : null;
      if (eid == null) return;
      const w = watchedTargets.get(eid);
      if (w?.reused) return;
      const e = bot.entities?.[eid];
      const meta = (e ? readDropMeta(bot, e, session) : null) ?? w?.meta ?? null;

      let relevant = false;
      if (isSingleMode) {
        relevant = eid === targetId;
      } else if (w) {
        relevant = true;
      } else if (e?.name === 'item' && !excludeIds.has(eid)) {
        if (!e.position || !origin || distance(e.position, origin) <= radius) {
          relevant = matchesFilter(itemFilter, meta, e) &&
            (!variantFilter || !meta?.variantKey || meta.variantKey === variantFilter);
        }
      }
      if (!relevant) return;
      if (meta) noteTrackedItem(meta);

      const selfCollect = pkt?.collectorEntityId === bot.entity?.id;
      if (selfCollect) {
        otherCollectedIds.delete(eid);
        selfCollectedIds.add(eid);
        selfCollectAt = clock();
      } else {
        selfCollectedIds.delete(eid);
        otherCollectedIds.add(eid);
      }
      woke = true;
    };

    const onServerInventory = () => {
      woke = true;
    };

    const onSlotMicrotask = () => {
      queueMicrotask(() => {
        woke = true;
      });
    };

    const onEntityMeta = () => {
      woke = true;
    };

    onClientPacket(bot, 'collect', onCollect);
    onClientPacket(bot, 'entity_destroy', onEntityDestroy);
    onClientPacket(bot, 'entity_metadata', onEntityMeta);
    onClientPacket(bot, 'set_slot', onSlotMicrotask);
    onClientPacket(bot, 'window_items', onSlotMicrotask);
    bot.on?.('entitySpawn', onEntitySpawn);
    bot.on?.('entityMoved', onEntityMoved);
    bot.on?.('entityUpdate', onEntityMeta);
    bot.on?.('entityGone', onEntityGone);
    eventEmitter?.on?.('serverInventory', onServerInventory);

    const cleanupListeners = () => {
      offClientPacket(bot, 'collect', onCollect);
      offClientPacket(bot, 'entity_destroy', onEntityDestroy);
      offClientPacket(bot, 'entity_metadata', onEntityMeta);
      offClientPacket(bot, 'set_slot', onSlotMicrotask);
      offClientPacket(bot, 'window_items', onSlotMicrotask);
      bot.off?.('entitySpawn', onEntitySpawn);
      bot.off?.('entityMoved', onEntityMoved);
      bot.off?.('entityUpdate', onEntityMeta);
      bot.off?.('entityGone', onEntityGone);
      eventEmitter?.off?.('serverInventory', onServerInventory);
    };

    const blockedUntil = new Map<number, number>();
    const failedNavIds = new Set<number>();
    const driftResetCount = new Map<number, number>();
    const searchBudgetRetries = new Map<number, number>();
    const MAX_DRIFT_RESETS = 3;
    const lastPosById = new Map<number, { x: number; y: number; z: number }>();
    const prevDistById = new Map<number, number>();
    const edgeSeenAt = new Map<number, number>();
    const inBoxSince = new Map<number, number>();
    const nudgedIds = new Set<number>();

    const isLiveSameTarget = (eid: number, e: EntityLike | null | undefined): boolean => {
      if (!e || e.name !== 'item' || e.isValid === false || !e.position) return false;
      const w = watchedTargets.get(eid);
      if (!w) return true;
      if (w.reused || w.destroyed) return false;
      if (w.uuid && e.uuid && w.uuid !== e.uuid) {
        w.reused = true;
        return false;
      }
      if (e !== w.ref) {
        w.reused = true;
        return false;
      }
      return true;
    };

    const readMatching = (now: number) => {
      const out: Array<{
        entity: EntityLike;
        name: string | null;
        count: number;
        variantKey: string | null;
        canFit: boolean;
        inBox: boolean;
        dist: number;
      }> = [];
      const entities: EntityLike[] = isSingleMode && targetId != null
        ? (bot.entities?.[targetId] ? [bot.entities[targetId]] : [])
        : Object.values(bot.entities ?? {});

      for (const e of entities) {
        if (!e || e.name !== 'item' || e.isValid === false || !e.position) continue;
        if (excludeIds.has(e.id)) continue;
        if (!isSingleMode && opts.ignoreDropIds?.has?.(e.id)) continue;
        if (isSingleMode && targetId != null) {
          if (e.id !== targetId || !isLiveSameTarget(targetId, e)) continue;
        } else {
          if (origin && distance(e.position, origin) > radius) continue;
        }
        const meta = readDropMeta(bot, e, session);
        if (!isSingleMode) {
          if (!matchesFilter(itemFilter, meta, e)) continue;
          if (variantFilter && meta?.variantKey && meta.variantKey !== variantFilter) continue;
        }
        if (meta) noteTrackedItem(meta);

        let w = watchedTargets.get(e.id);
        if (!w) {
          w = {
            ref: e,
            uuid: e.uuid ?? null,
            spawnKey: session?.entitySpawnKeys?.get(e.id) ?? (e.uuid ? `${e.id}:${e.uuid}` : null),
            destroyed: false,
            reused: false,
            meta,
            lastPos: xyz(e.position),
          };
          watchedTargets.set(e.id, w);
        } else {
          if (meta && !w.meta) w.meta = meta;
          w.lastPos = xyz(e.position);
        }

        const botEntity = bot.entity!;
        const inBox = withinPickupBox(botEntity.position, e.position, botEntity.width, botEntity.height);
        if (inBox) {
          reached = true;
          if (!inBoxSince.has(e.id)) inBoxSince.set(e.id, now);
        }

        const canFit = (!meta?.name || !ledger)
          ? true
          : canInventoryFitItem(ledger, meta, data);

        out.push({
          entity: e,
          name: meta?.name ?? null,
          count: meta?.count ?? 1,
          variantKey: meta?.variantKey ?? null,
          canFit,
          inBox,
          dist: distance(botEntity.position, e.position),
        });
      }
      out.sort((a, b) => (a.dist - b.dist) || (a.entity.id - b.entity.id));
      return out;
    };

    const syncSessionCollectMaps = () => {
      if (!isSingleMode || targetId == null || !session || watchedTargets.get(targetId)?.reused) return;
      const selfRec = session.collectedBySelf?.get(targetId);
      const selfEventSeq = typeof selfRec?.eventSeq === 'number' ? selfRec.eventSeq : null;
      const selfAt = typeof selfRec?.at === 'number' ? selfRec.at : null;
      if (selfRec && (selfEventSeq != null ? selfEventSeq > startCollectEventSeq : (selfAt != null && selfAt >= now0))) {
        selfCollectedIds.add(targetId);
        selfCollectAt ??= selfAt ?? clock();
      }
      const otherRec = session.collectedByOther?.get(targetId);
      const otherEventSeq = typeof otherRec?.eventSeq === 'number' ? otherRec.eventSeq : null;
      const otherAt = typeof otherRec?.at === 'number' ? otherRec.at : null;
      if (otherRec && (otherEventSeq != null ? otherEventSeq > startCollectEventSeq : (otherAt != null && otherAt >= now0))) {
        otherCollectedIds.add(targetId);
      }
    };

    const channel = clientChannel(bot);
    const evList: Array<[EventSourceLike | null | undefined, string]> = [
      [channel, 'collect'],
      [channel, 'entity_destroy'],
      [channel, 'entity_metadata'],
      [channel, 'set_slot'],
      [channel, 'window_items'],
      [bot, 'entitySpawn'],
      [bot, 'entityMoved'],
      [bot, 'entityUpdate'],
      [bot, 'entityGone'],
      ...(eventEmitter ? [[eventEmitter, 'serverInventory'] as [EventSourceLike, string]] : []),
    ];

    try {
      while (clock() < outerDeadline) {
        guard();
        syncSessionCollectMaps();
        const now = clock();
        const matching = readMatching(now);
        if (matching.length > 0) sawAnyMatch = true;

        for (const m of matching) {
          const prevPos = lastPosById.get(m.entity.id);
          if (prevPos && distance(prevPos, m.entity.position) > 0.25) {
            if (blockedUntil.has(m.entity.id) || failedNavIds.has(m.entity.id)) {
              const resets = driftResetCount.get(m.entity.id) ?? 0;
              if (resets < MAX_DRIFT_RESETS) {
                driftResetCount.set(m.entity.id, resets + 1);
                blockedUntil.delete(m.entity.id);
                failedNavIds.delete(m.entity.id);
              }
            }
            lastPosById.set(m.entity.id, xyz(m.entity.position));
          } else if (!prevPos) {
            lastPosById.set(m.entity.id, xyz(m.entity.position));
          }
        }

        if (matching.length > 0 && matching.every((m) => !m.canFit)) {
          lastNavReason = 'inventory_full';
          break;
        }

        const obtainedNow = computeNetObtained();

        if (isSingleMode && targetId != null && matching.length === 0) {
          if (obtainedNow > 0 || otherCollectedIds.has(targetId)) {
            break;
          }
          if (selfCollectedIds.has(targetId)) {
            const graceRem = Math.min(
              Math.max(0, (selfCollectAt ?? now) + collectInventoryGraceMs - now),
              Math.max(0, outerDeadline - now)
            );
            if (graceRem <= 0) break;
            woke = false;
            await this.#waitEventDriven(ctx, op, () => woke || computeNetObtained() > 0, graceRem, evList);
            if (computeNetObtained() > 0) break;
            continue;
          }
          // #99: If the original drop merged into a nearby same-item stack (<= 2m), follow the merged entity.
          const oldWatch = watchedTargets.get(targetId);
          const oldPos = oldWatch?.lastPos;
          const oldMeta = oldWatch?.meta ?? initialSingleMeta;
          if (oldPos && oldMeta?.name) {
            let merged: { entity: EntityLike; meta: DropMeta } | null = null;
            let bestDist = Infinity;
            for (const cand of Object.values(bot.entities ?? {})) {
              if (!cand || cand.name !== 'item' || cand.isValid === false || !cand.position) continue;
              if (cand.id === targetId || excludeIds.has(cand.id) || watchedTargets.get(cand.id)?.destroyed) continue;
              const d = distance(cand.position, oldPos);
              if (d > 2.0) continue;
              const cm = readDropMeta(bot, cand, session);
              if (!cm || cm.name !== oldMeta.name) continue;
              if (oldMeta.variantKey && cm.variantKey && cm.variantKey !== oldMeta.variantKey) continue;
              if (d < bestDist) { bestDist = d; merged = { entity: cand, meta: cm }; }
            }
            if (merged) {
              targetId = merged.entity.id;
              watchedTargets.set(targetId, {
                ref: merged.entity,
                uuid: merged.entity.uuid ?? null,
                spawnKey: session?.entitySpawnKeys?.get(targetId) ?? (merged.entity.uuid ? `${targetId}:${merged.entity.uuid}` : null),
                destroyed: false,
                reused: false,
                meta: merged.meta,
                lastPos: xyz(merged.entity.position),
              });
              noteTrackedItem(merged.meta);
              continue;
            }
          }
          // Entity disappeared with 0 gain and no collect packet: do NOT blind-sleep 250ms.
          break;
        }

        if (!isSingleMode && matching.length === 0) {
          if (selfCollectedIds.size > 0 && obtainedNow === 0) {
            const graceRem = Math.min(
              Math.max(0, (selfCollectAt ?? now) + collectInventoryGraceMs - now),
              Math.max(0, outerDeadline - now)
            );
            if (graceRem > 0) {
              woke = false;
              await this.#waitEventDriven(ctx, op, () => woke || computeNetObtained() > 0, graceRem, evList);
              continue;
            }
            break;
          }
          if (waitForSpawnMs <= 0) break;
          quietSince ??= now;
          const quietElapsed = now - quietSince;
          const quietTarget = obtainedNow > 0 || sawAnyMatch ? Math.min(80, waitForSpawnMs) : waitForSpawnMs;
          if (quietElapsed >= quietTarget) break;
          const qWait = Math.min(Math.max(1, quietTarget - quietElapsed), Math.max(1, outerDeadline - now));
          woke = false;
          await this.#waitEventDriven(ctx, op, () => woke, qWait, evList);
          continue;
        }

        quietSince = null;
        const candidate = matching.find((m) => m.canFit && (blockedUntil.get(m.entity.id) ?? 0) <= now);
        if (!candidate) {
          // All remaining fittable targets are blocked. Do not blind-sleep if static and already attempted.
          const anyMoving = matching.some((m) =>
            m.canFit &&
            (driftResetCount.get(m.entity.id) ?? 0) < MAX_DRIFT_RESETS &&
            Math.hypot(m.entity.velocity?.x ?? 0, m.entity.velocity?.z ?? 0) > 0.02
          );
          if (!anyMoving && matching.every((m) => !m.canFit || failedNavIds.has(m.entity.id))) {
            break;
          }
          let nextWake = Math.max(1, outerDeadline - now);
          for (const m of matching) {
            const until = blockedUntil.get(m.entity.id);
            if (until != null) nextWake = Math.min(nextWake, Math.max(1, until - now));
          }
          if (nextWake <= 0) break;
          woke = false;
          await this.#waitEventDriven(ctx, op, () => woke, Math.min(nextWake, 150), evList);
          continue;
        }

        const eid = candidate.entity.id;
        const curDist = candidate.dist;
        const prevDist = prevDistById.get(eid) ?? curDist;
        prevDistById.set(eid, curDist);
        const horizSpeed = Math.hypot(candidate.entity.velocity?.x ?? 0, candidate.entity.velocity?.z ?? 0);
        const converging = curDist < prevDist - 0.02 || horizSpeed > 0.02;

        let nudgeClose = false;
        if (candidate.inBox) {
          if (converging) {
            edgeSeenAt.delete(eid);
          } else {
            const seenAt = edgeSeenAt.get(eid) ?? now;
            edgeSeenAt.set(eid, seenAt);
            nudgeClose = !idle && (now - seenAt) >= nudgeAfterMs && curDist > nudgeDist && !nudgedIds.has(eid);
          }
        }

        if (!candidate.inBox || nudgeClose) {
          if (typeof runNavigation !== 'function') {
            lastNavReason = 'no_navigation';
            break;
          }
          const rem = outerDeadline - clock();
          if (rem <= 10) break;
          const goal = nudgeClose
            ? {
                ...Goals.within(xyz(candidate.entity.position), 0.3),
                valid: () => isLiveSameTarget(eid, bot.entities?.[eid]),
              }
            : Goals.pickup(() => {
                const live = bot.entities?.[eid];
                return isLiveSameTarget(eid, live) ? projectDropTarget(live, terrain) : null;
              });
          try {
            const stepTimeoutMs = computePickupStepTimeoutMs({
              isSingleEntity: opts.entityId != null, explicitStepCap: opts.navStepTimeoutMs ?? this.deps.navStepTimeoutMs, navStepTimeoutMs, remMs: rem,
            });
            const allowLipBreak = Boolean(
              !idle &&
              !opts.recoverDrops &&
              opts.routeSpec?.mode === 'wilderness' &&
              (opts.routeSpec?.maxBreak ?? 0) >= 1
            );
            const navRouteSpec: UnknownRecord = allowLipBreak
              ? { ...(opts.routeSpec ?? {}), mode: 'wilderness', maxBreak: Math.min(1, opts.routeSpec?.maxBreak ?? 1), maxPlace: 0 }
              : { ...(opts.routeSpec ?? {}), mode: 'safe', maxBreak: 0, maxPlace: 0, ...(idle && { allowOpenDoors: false }) };
            const navRes = await runNavigation(
              goal,
              navRouteSpec,
              deriveOperationContext(op, { timeoutMs: stepTimeoutMs, ...(idle && { shortStep: true }) })
            );
            const edits = navRes?.edits;
            for (const k of ['broken', 'placed', 'opened']) {
              if (edits && Number.isFinite(edits[k])) navEdits[k] = (navEdits[k] ?? 0) + edits[k];
            }
            if (navRes?.pendingWrite || navRes?.effects === FX.UNKNOWN || navRes?.dispatch === 'inDoubt') {
              navDispatched = true;
              navEffects = FX.UNKNOWN;
              lastNavReason = navRes.reason ?? 'unconfirmed_edit';
              break;
            }
            navDispatched ||= navRes?.dispatched !== false && navRes?.dispatch !== 'notSent';
            if (edits?.broken || edits?.placed || edits?.opened) {
              if (isSingleMode && navRes?.reason === 'target_gone' && navRes?.effects === FX.PARTIAL) routeEndedAtGoneTarget = true;
              else navEffects = mergeEffects(navEffects, navRes?.effects);
            }
            guard();
            const liveAfter = bot.entities?.[eid];
            const targetAnchor = liveAfter?.position ?? watchedTargets.get(eid)?.lastPos ?? null;
            const nowInBox = Boolean(
              targetAnchor &&
              withinPickupBox(bot.entity.position, targetAnchor, bot.entity.width, bot.entity.height)
            );
            if (nowInBox) {
              reached = true;
              if (!inBoxSince.has(eid)) inBoxSince.set(eid, clock());
            } else if (navRes?.reached && targetAnchor && !isLiveSameTarget(eid, liveAfter)) {
              reached = true;
            }
            if (nudgeClose) nudgedIds.add(eid);
            const distAfter = isLiveSameTarget(eid, liveAfter) && liveAfter?.position && bot.entity?.position
              ? distance(bot.entity.position, liveAfter.position)
              : curDist;
            if ((!navRes?.reached && navRes?.reason !== 'target_gone') || (isLiveSameTarget(eid, liveAfter) && !nowInBox)) {
              lastNavReason = navRes?.reason ?? (nowInBox ? 'no_path' : 'unreachable');
              const retriesUsed = searchBudgetRetries.get(eid) ?? 0;
              if (canRetryPickupSearchBudget({ reason: navRes?.reason, reached: Boolean(navRes?.reached), sameTargetLive: isLiveSameTarget(eid, liveAfter), nowInBox, distAfter, curDist, remMs: outerDeadline - clock(), retriesUsed })) {
                searchBudgetRetries.set(eid, retriesUsed + 1);
                continue;
              }
              blockedUntil.set(eid, clock() + blockedCooldownMs);
              failedNavIds.add(eid);
            }
          } catch (err: unknown) {
            const errRec = asRecord(err);
            const code = typeof errRec?.code === 'string' ? errRec.code : null;
            if (code !== E.NO_PATH && code !== E.TIMEOUT) throw err;
            const details = asRecord(errRec?.details);
            navDispatched ||= details?.dispatch !== 'notSent';
            if (details?.effects === FX.UNKNOWN || details?.dispatch === 'inDoubt') {
              navEffects = FX.UNKNOWN;
              lastNavReason = typeof details.reason === 'string' ? details.reason : 'unconfirmed_edit';
              break;
            }
            lastNavReason = code === E.TIMEOUT ? 'timeout' : 'no_path';
            blockedUntil.set(eid, clock() + blockedCooldownMs);
            failedNavIds.add(eid);
          }
          continue;
        }

        // Inside pickup box and not needing an edge nudge yet: wait cleanly for pickup delay / collect / nudge.
        const boxStart = inBoxSince.get(eid) ?? now;
        const maxInBoxAt = boxStart + maxInBoxWaitMs;
        if (now >= maxInBoxAt) {
          lastNavReason = 'pickup_not_collected';
          if (isSingleMode) break;
          blockedUntil.set(eid, now + blockedCooldownMs);
          failedNavIds.add(eid);
          continue;
        }

        const nudgeAt = (!nudgedIds.has(eid) && curDist > nudgeDist)
          ? (edgeSeenAt.get(eid) ?? now) + nudgeAfterMs
          : Infinity;
        const nextWake = Math.min(
          Math.max(1, maxInBoxAt - now),
          Number.isFinite(nudgeAt) ? Math.max(1, nudgeAt - now) : Infinity,
          Math.max(1, outerDeadline - now),
          180
        );
        woke = false;
        await this.#waitEventDriven(ctx, op, () => woke, nextWake, evList);
      }
    } finally {
      cleanupListeners();
    }

    syncSessionCollectMaps();
    const collected = selfCollectedIds.size > 0;
    const collectedByOther = otherCollectedIds.size > 0;
    // A net gain from another drop cannot outweigh the exact target's collect packet.
    const obtained = isSingleMode && collectedByOther ? 0 : computeNetObtained();
    const remaining = readMatching(clock()).map((m) => ({
      id: m.entity.id,
      item: m.name,
      count: m.count,
      ...(m.variantKey && { variantKey: m.variantKey }),
      pos: xyz(m.entity.position),
    }));

    const dispatch = navDispatched ? 'sent' : 'notSent';

    let status = 'ok';
    let reason: string | null = null;
    const inventoryPending = collected && !(obtained > 0);
    if (obtained > 0) {
      reason = collected ? 'collected' : null;
    } else if (inventoryPending) {
      status = 'unconfirmed';
      reason = 'unconfirmed_inventory';
    } else if (collectedByOther && (isSingleMode || remaining.length === 0)) {
      status = 'blocked';
      reason = 'collected_by_other';
    } else if (remaining.length > 0) {
      status = 'blocked';
      reason = lastNavReason ?? (reached ? 'pickup_not_collected' : 'unreachable');
    } else if (isSingleMode) {
      status = 'blocked';
      reason = 'drop_vanished';
    }

    const singleName = initialSingleMeta?.name ?? (targetId != null ? watchedTargets.get(targetId)?.meta?.name : null) ?? null;
    // Collection can invalidate the last navigation goal after all edits were confirmed.
    const unresolvedRoute = routeEndedAtGoneTarget && !(collected && obtained > 0);
    const effects = mergeEffects(inventoryPending ? FX.UNKNOWN : FX.CONFIRMED, navEffects, unresolvedRoute ? FX.PARTIAL : null);
    if (navEffects === FX.UNKNOWN) {
      status = 'unconfirmed';
      reason = lastNavReason;
    }
    return {
      status,
      reached,
      collected,
      collectedByOther,
      obtained,
      effects,
      edits: navEdits,
      dispatch,
      ...(dispatch === 'notSent' && status === 'blocked' && { wholeCallNotSent: true }),
      reason,
      ...(isSingleMode ? { entityId: targetId } : {}),
      ...(selfCollectedIds.size > 0 ? { collectedEntityIds: [...selfCollectedIds] } : {}),
      ...(obtained > 0 && singleName ? { inventoryDelta: { item: singleName, delta: obtained } } : {}),
      remaining,
      pos: botPosNow(),
    };
  }
}

/**
 * Factory creating a unified `PickupController` instance.
 */
export function createPickupController(deps: PickupControllerDeps = {}): PickupController {
  return new PickupController(deps);
}
