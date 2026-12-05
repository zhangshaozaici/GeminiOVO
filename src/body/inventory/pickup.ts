import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX, mergeEffects } from '../../contracts/index.js';
import { deriveOperationContext } from '../action-txn.js';
import { Goals } from '../navigation/goals.js';
import { cell, distance, key, offset, withinPickupBox } from '../navigation/terrain.js';
import { canInventoryFitItem, itemVariantKey } from './capacity.js';
import { safeDroppedItem } from './player-slots.js';

const DEFAULT_RADIUS = 4.5;
const DEFAULT_PICKUP_DELAY_MS = 500;
const DEFAULT_NUDGE_AFTER_MS = 150;
const DEFAULT_NUDGE_DIST = 0.35;
const DEFAULT_BLOCKED_COOLDOWN_MS = 800;
const DEFAULT_NAV_STEP_TIMEOUT_MS = 3000;
const DEFAULT_COLLECT_INVENTORY_GRACE_MS = 80;
const DEFAULT_SWEEP_TIMEOUT_MS = 3000;

function xyz(p: any) {
  return { x: p.x, y: p.y, z: p.z };
}

/**
 * Projects a falling/airborne dropped item's target position down onto the
 * nearest loaded solid/non-air surface (up to `maxSteps` blocks below) so
 * navigation plans toward where the item will land.
 */
export function projectDropTarget(live: any, terrain: any = null, { maxSteps = 3 } = {}) {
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
export function dropApproachKey(terrain: any, from: any, to: any) {
  const a=cell(from), b=cell(to), steps=Math.max(1,Math.ceil(distance(a,b)));
  const seen=new Set(), state=[];
  for (let i=0;i<=steps;i++) {
    const p=cell({x:a.x+.5+(b.x-a.x)*i/steps,y:a.y+.5+(b.y-a.y)*i/steps,z:a.z+.5+(b.z-a.z)*i/steps});
    for (const [x,z] of [[0,0],[1,0],[-1,0],[0,1],[0,-1]]) for (let y=-1;y<=1;y++) {
      const q=offset(p,x,y,z), k=key(q);
      if (seen.has(k)) continue;
      seen.add(k);
      const block=terrain.at(q);
      state.push(block.fenced?'f':block.stateId??block.name??'?');
    }
  }
  return `${key(a)}>${key(b)}|${state.join(',')}`;
}

function normalizeItemFilter(raw: any) {
  if (raw == null) return null;
  if (typeof raw === 'function') return { kind: 'fn', test: raw };
  if (typeof raw === 'string') return { kind: 'set', names: new Set([raw]) };
  if (raw instanceof Set) return { kind: 'set', names: raw };
  if (Array.isArray(raw)) return { kind: 'set', names: new Set(raw.filter((s) => typeof s === 'string')) };
  return null;
}

function matchesFilter(filter: any, info: any, entity: any) {
  if (!filter) return true;
  if (filter.kind === 'fn') return Boolean(filter.test(info, entity));
  return Boolean(info?.name && filter.names.has(info.name));
}

function readDropMeta(bot: any, entity: any, session: any) {
  const dropped = safeDroppedItem(bot, entity);
  if (dropped?.name) {
    return {
      name: dropped.name,
      count: dropped.count ?? 1,
      nbt: dropped.nbt ?? null,
      variantKey: itemVariantKey(dropped),
    };
  }
  const tracked = session?.trackedDrops?.get(entity?.id);
  if (tracked?.item) {
    return {
      name: tracked.item,
      count: tracked.count ?? 1,
      nbt: tracked.nbt ?? null,
      variantKey: tracked.variantKey ?? tracked.item,
    };
  }
  return null;
}

function sumStorageSlots(slotMap: any, matchFn: any) {
  if (!(slotMap instanceof Map)) return 0;
  let total = 0;
  for (const [slot, entry] of slotMap) {
    if (slot < 9 || slot > 45) continue;
    if (!entry || entry.state === 'present_unknown' || !entry.name || (entry.count ?? 0) <= 0) continue;
    if (matchFn(entry)) total += entry.count;
  }
  return total;
}

function resolveSnapshotMap(getSlotSnapshot: any, ledger: any) {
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
  declare deps: Record<string, any>;

  constructor(deps: Record<string, any> = {}) {
    this.deps = deps;
  }

  #resolveContext() {
    const d = this.deps;
    const bot = typeof d.getBot === 'function' ? d.getBot() : (d.bot ?? d.session?.bot ?? null);
    const session = typeof d.getSession === 'function' ? d.getSession() : (d.session ?? null);
    const ledger = typeof d.getLedger === 'function' ? d.getLedger() : (d.ledger ?? null);
    const data = typeof d.getData === 'function' ? d.getData() : (d.data ?? null);
    const terrain = typeof d.getTerrain === 'function' ? d.getTerrain() : (typeof d.terrain === 'function' ? d.terrain() : (d.terrain ?? null));
    const eventEmitter = d.eventEmitter ?? d.emitter ?? null;
    const getEpoch = typeof d.getEpoch === 'function' ? d.getEpoch : () => d.epoch ?? 0;
    const getDimension = typeof d.getDimension === 'function' ? d.getDimension : () => bot?.game?.dimension ?? null;
    const getAuthoritativeCount = typeof d.getAuthoritativeCount === 'function'
      ? d.getAuthoritativeCount
      : (name: any) => ledger?.count?.(name) ?? 0;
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

  async #waitEventDriven(ctx: any, op: any, checkFn: any, timeoutMs: any, events: any) {
    if (checkFn()) return true;
    if (timeoutMs <= 0) return false;
    if (typeof ctx.waitForCondition === 'function') {
      return ctx.waitForCondition(op, checkFn, timeoutMs, events);
    }
    const signal = op?.signal ?? null;
    await new Promise<void>((resolve, reject) => {
      let timer: any = null;
      const unsubs: any[] = [];
      const cleanup = () => {
        clearTimeout(timer);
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
          signal.reason instanceof ContractError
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
        unsubs.push(() => emitter.off(ev, evaluate));
      }
      signal?.addEventListener?.('abort', onAbort, { once: true });
      timer = setTimeout(done, timeoutMs);
      if (signal?.aborted) onAbort();
    });
    op?.guard?.();
    return checkFn();
  }

  async pickup(opts: Record<string, any> = {}, op: Record<string, any> = {}) {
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
    const makeEarlyBlocked = (reason: any, extra = {}) => ({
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
    const isSingleMode = targetId != null, idle=opts.idle===true;
    const excludeIds = new Set([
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
    const outerDeadline = Math.min(
      opts.deadline ?? op?.deadline ?? Infinity,
      now0 + (opts.timeoutMs ?? DEFAULT_SWEEP_TIMEOUT_MS)
    );

    const radius = opts.radius ?? DEFAULT_RADIUS;
    const origin = opts.origin ? xyz(opts.origin) : botPosNow();
    const itemFilter = normalizeItemFilter(opts.items ?? opts.drops ?? opts.filter);
    const variantFilter = opts.variantKey ?? null;

    const watchedTargets = new Map();
    const trackedNames = new Set(itemFilter?.kind === 'set' ? itemFilter.names : []);
    const trackedVariants = new Set(variantFilter ? [variantFilter] : []);

    let initialSingleMeta = null;
    if (isSingleMode) {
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
    const beforeFallbackCounts = new Map();
    for (const name of trackedNames) {
      beforeFallbackCounts.set(name, getAuthoritativeCount(name));
    }

    const slotEntryMatches = (entry: any) => {
      if (!entry?.name) return false;
      if (trackedVariants.size > 0) {
        return trackedVariants.has(itemVariantKey(entry));
      }
      if (trackedNames.size > 0) {
        return trackedNames.has(entry.name);
      }
      if (itemFilter) {
        return matchesFilter(itemFilter, { name: entry.name, count: entry.count, nbt: entry.nbt, variantKey: itemVariantKey(entry) }, null);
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

    const selfCollectedIds = new Set();
    const otherCollectedIds = new Set();
    let selfCollectAt = null;
    let woke = false;
    let navDispatched = false;
    let navEffects: string = FX.CONFIRMED;
    let routeEndedAtGoneTarget = false;
    const navEdits: Record<string, number> = { broken:0, placed:0 };
    let reached = false;
    let lastNavReason = null;
    let sawAnyMatch = isSingleMode;
    let quietSince = null;

    const startCollectEventSeq = session?.collectEventSeq ?? 0;
    const isScopeAlive = () =>
      getEpoch() === startEpoch && (startDimension == null || getDimension() === startDimension);

    const noteTrackedItem = (meta: any) => {
      if (!meta?.name) return;
      trackedNames.add(meta.name);
      if (!beforeFallbackCounts.has(meta.name)) {
        beforeFallbackCounts.set(meta.name, getAuthoritativeCount(meta.name));
      }
      if (meta.variantKey && meta.variantKey !== meta.name) {
        trackedVariants.add(meta.variantKey);
      }
    };

    const markDestroyed = (eid: any) => {
      const w = watchedTargets.get(eid);
      if (w) {
        w.destroyed = true;
        woke = true;
      }
    };

    const onEntityGone = (e: any) => {
      if (e?.id == null) return;
      const w = watchedTargets.get(e.id);
      if (w && (e === w.ref || !w.uuid || e.uuid === w.uuid)) {
        markDestroyed(e.id);
      }
    };

    const onEntityDestroy = (pkt: any) => {
      if (!Array.isArray(pkt?.entityIds)) return;
      for (const id of pkt.entityIds) markDestroyed(id);
    };

    const onEntitySpawn = (e: any) => {
      if (e?.id == null) return;
      const w = watchedTargets.get(e.id);
      if (w) {
        if (w.destroyed || e !== w.ref || (w.uuid && e.uuid !== w.uuid)) {
          w.reused = true;
        }
      }
      woke = true;
    };

    const onEntityMoved = (e: any) => {
      if (e?.id == null) return;
      const w = watchedTargets.get(e.id);
      if (w && !w.reused && e.position) {
        w.lastPos = xyz(e.position);
      }
      woke = true;
    };

    const onCollect = (pkt: any) => {
      if (!isScopeAlive()) return;
      const eid = pkt?.collectedEntityId;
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
        if (!e.position || distance(e.position, origin) <= radius) {
          relevant = matchesFilter(itemFilter, meta, e) &&
            (!variantFilter || !meta?.variantKey || meta.variantKey === variantFilter);
        }
      }
      if (!relevant) return;
      if (meta) noteTrackedItem(meta);

      const selfCollect = pkt.collectorEntityId === bot.entity?.id;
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

    bot._client?.on?.('collect', onCollect);
    bot._client?.on?.('entity_destroy', onEntityDestroy);
    bot._client?.on?.('entity_metadata', onEntityMeta);
    bot._client?.on?.('set_slot', onSlotMicrotask);
    bot._client?.on?.('window_items', onSlotMicrotask);
    bot.on?.('entitySpawn', onEntitySpawn);
    bot.on?.('entityMoved', onEntityMoved);
    bot.on?.('entityUpdate', onEntityMeta);
    bot.on?.('entityGone', onEntityGone);
    eventEmitter?.on?.('serverInventory', onServerInventory);

    const cleanupListeners = () => {
      bot._client?.off?.('collect', onCollect);
      bot._client?.off?.('entity_destroy', onEntityDestroy);
      bot._client?.off?.('entity_metadata', onEntityMeta);
      bot._client?.off?.('set_slot', onSlotMicrotask);
      bot._client?.off?.('window_items', onSlotMicrotask);
      bot.off?.('entitySpawn', onEntitySpawn);
      bot.off?.('entityMoved', onEntityMoved);
      bot.off?.('entityUpdate', onEntityMeta);
      bot.off?.('entityGone', onEntityGone);
      eventEmitter?.off?.('serverInventory', onServerInventory);
    };

    const blockedUntil = new Map();
    const failedNavIds = new Set();
    const lastPosById = new Map();
    const prevDistById = new Map();
    const edgeSeenAt = new Map();
    const inBoxSince = new Map();
    const nudgedIds = new Set();

    const isLiveSameTarget = (eid: any, e: any) => {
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

    const readMatching = (now: any) => {
      const out = [];
      const entities = isSingleMode
        ? (bot.entities?.[targetId] ? [bot.entities[targetId]] : [])
        : Object.values(bot.entities ?? {});

      for (const e of entities) {
        if (!e || e.name !== 'item' || e.isValid === false || !e.position) continue;
        if (excludeIds.has(e.id)) continue;
        if (!isSingleMode && opts.ignoreDropIds?.has?.(e.id)) continue;
        if (isSingleMode) {
          if (e.id !== targetId || !isLiveSameTarget(targetId, e)) continue;
        } else {
          if (distance(e.position, origin) > radius) continue;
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

        const inBox = withinPickupBox(bot.entity.position, e.position, bot.entity.width, bot.entity.height);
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
          dist: distance(bot.entity.position, e.position),
        });
      }
      out.sort((a, b) => (a.dist - b.dist) || (a.entity.id - b.entity.id));
      return out;
    };

    const syncSessionCollectMaps = () => {
      if (!isSingleMode || !session || watchedTargets.get(targetId)?.reused) return;
      const selfRec = session.collectedBySelf?.get(targetId);
      if (selfRec && (selfRec.eventSeq != null ? selfRec.eventSeq > startCollectEventSeq : selfRec.at >= now0)) {
        selfCollectedIds.add(targetId);
        selfCollectAt ??= selfRec.at ?? clock();
      }
      const otherRec = session.collectedByOther?.get(targetId);
      if (otherRec && (otherRec.eventSeq != null ? otherRec.eventSeq > startCollectEventSeq : otherRec.at >= now0)) {
        otherCollectedIds.add(targetId);
      }
    };

    const evList = [
      [bot._client, 'collect'],
      [bot._client, 'entity_destroy'],
      [bot._client, 'entity_metadata'],
      [bot._client, 'set_slot'],
      [bot._client, 'window_items'],
      [bot, 'entitySpawn'],
      [bot, 'entityMoved'],
      [bot, 'entityUpdate'],
      [bot, 'entityGone'],
      ...(eventEmitter ? [[eventEmitter, 'serverInventory']] : []),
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
            blockedUntil.delete(m.entity.id);
            failedNavIds.delete(m.entity.id);
          }
          lastPosById.set(m.entity.id, xyz(m.entity.position));
        }

        if (matching.length > 0 && matching.every((m) => !m.canFit)) {
          lastNavReason = 'inventory_full';
          break;
        }

        const obtainedNow = computeNetObtained();

        if (isSingleMode && matching.length === 0) {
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
            let merged: any = null;
            let bestDist = Infinity;
            for (const cand of Object.values(bot.entities ?? {}) as any[]) {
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
            m.canFit && Math.hypot(m.entity.velocity?.x ?? 0, m.entity.velocity?.z ?? 0) > 0.02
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
            const explicitStepCap = opts.navStepTimeoutMs ?? this.deps.navStepTimeoutMs;
            const stepTimeoutMs = (opts.entityId != null && explicitStepCap == null)
              ? rem
              : Math.min(navStepTimeoutMs, rem);
            const allowLipBreak = Boolean(
              !idle &&
              !opts.recoverDrops &&
              opts.routeSpec?.mode === 'wilderness' &&
              (opts.routeSpec?.maxBreak ?? 0) >= 1
            );
            const navRouteSpec = allowLipBreak
              ? { ...(opts.routeSpec ?? {}), mode: 'wilderness', maxBreak: Math.min(1, opts.routeSpec.maxBreak), maxPlace: 0 }
              : { ...(opts.routeSpec ?? {}), mode: 'safe', maxBreak: 0, maxPlace: 0, ...(idle && { allowOpenDoors: false }) };
            const navRes = await runNavigation(
              goal,
              navRouteSpec,
              deriveOperationContext(op, { timeoutMs: stepTimeoutMs, ...(idle && { shortStep: true }) })
            );
            const edits=navRes?.edits;
            for (const k of ['broken','placed','opened']) {
              if (Number.isFinite(edits?.[k])) navEdits[k]=(navEdits[k] ?? 0)+edits[k];
            }
            if (navRes?.pendingWrite || navRes?.effects===FX.UNKNOWN || navRes?.dispatch==='inDoubt') {
              navDispatched=true;
              navEffects=FX.UNKNOWN;
              lastNavReason=navRes.reason ?? 'unconfirmed_edit';
              break;
            }
            navDispatched ||= navRes?.dispatched!==false && navRes?.dispatch!=='notSent';
            if (edits?.broken || edits?.placed || edits?.opened) {
              if (isSingleMode && navRes.reason==='target_gone' && navRes.effects===FX.PARTIAL) routeEndedAtGoneTarget=true;
              else navEffects=mergeEffects(navEffects,navRes.effects);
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
              if (
                !navRes?.reached &&
                navRes?.reason === 'search_budget' &&
                isLiveSameTarget(eid, liveAfter) &&
                !nowInBox &&
                distAfter < curDist - 0.5 &&
                (outerDeadline - clock()) > 300
              ) {
                continue;
              }
              blockedUntil.set(eid, clock() + blockedCooldownMs);
              failedNavIds.add(eid);
            }
          } catch (err: any) {
            if (![E.NO_PATH, E.TIMEOUT].includes(err?.code)) throw err;
            navDispatched ||= err.details?.dispatch!=='notSent';
            if (err.details?.effects===FX.UNKNOWN || err.details?.dispatch==='inDoubt') {
              navEffects=FX.UNKNOWN;
              lastNavReason=err.details.reason ?? 'unconfirmed_edit';
              break;
            }
            lastNavReason = err.code === E.TIMEOUT ? 'timeout' : 'no_path';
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
    let reason = null;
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

    const singleName = initialSingleMeta?.name ?? watchedTargets.get(targetId)?.meta?.name ?? null;
    // Collection can invalidate the last navigation goal after all edits were confirmed.
    const unresolvedRoute=routeEndedAtGoneTarget && !(collected && obtained>0);
    const effects=mergeEffects(inventoryPending ? FX.UNKNOWN : FX.CONFIRMED,navEffects,unresolvedRoute ? FX.PARTIAL : null);
    if (navEffects===FX.UNKNOWN) {
      status='unconfirmed';
      reason=lastNavReason;
    }
    return {
      status,
      reached,
      collected,
      collectedByOther,
      obtained,
      effects,
      edits:navEdits,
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
export function createPickupController(deps: Record<string, any> = {}) {
  return new PickupController(deps);
}
