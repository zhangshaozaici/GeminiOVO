import { scanAround } from '../scan-around.js';
import { key } from '../navigation/terrain.js';
import { buildToolSnapshot } from '../world-query/index.js';
import { handSlot, readAuthoritativeItems } from '../inventory/player-slots.js';
import { OFFHAND_SLOT } from '../inventory/capacity.js';
import { resolveBlockDropNames } from '../world/work-quote.js';
import { isDriverProtectedCell, normalize, vec, waitForDriverCondition, xyz } from '../world/driver-helpers.js';
import { isContainerMemoryRecordAllowed } from '../v5/window-policy-guard.js';
import type { CellFenceArg, MineflayerDriverHost, Vec3Like } from '../driver-types.js';
import {
  asNumber,
  asRecord,
  asString,
  isVec3Like,
  type BlockLike,
  type MineflayerBotLike,
  type SlotItemLike,
  type UnknownRecord,
} from '../protocol/types.js';

export interface DriverWorldHost extends MineflayerDriverHost {
  isNavBlockedCell(k: string, opts?: CellFenceArg): boolean;
  isWriteFencedCell(k: string, opts?: CellFenceArg): boolean;
  hasActiveNavFences(opts?: { includePrepared?: boolean; ignorePreparedPacket?: unknown }): boolean;
  _hasPendingDoorOrPrepared(k: string, opts?: { includePrepared?: boolean; ignorePreparedPacket?: unknown }): boolean;
}

export function driverPos(driver: MineflayerDriverHost) {
  return xyz(driver.bot.entity.position);
}

export function driverRawBlock(driver: MineflayerDriverHost, pos: Vec3Like): BlockLike | null {
  return driver.bot.blockAt?.(vec(pos).floored(), false) ?? null;
}

export function driverBlockAt(driver: MineflayerDriverHost, pos: Vec3Like): string | null {
  const b = driver.rawBlock(pos);
  return b ? normalize(b.name) : null;
}

export function driverAuthoritativeItems(
  driver: MineflayerDriverHost,
  bot: MineflayerBotLike | null | undefined,
  start = 9,
  end = 46,
): SlotItemLike[] {
  return readAuthoritativeItems(driver.ledger, bot, start, end);
}

export function driverDropNames(driver: MineflayerDriverHost, name: string, item: unknown): Set<string> {
  return resolveBlockDropNames(driver.data?.blockLoot, name, item);
}

export function driverWaitForCondition(
  op: Parameters<typeof waitForDriverCondition>[0],
  checkFn: () => boolean,
  timeoutMs: number,
  events: Parameters<typeof waitForDriverCondition>[3],
) {
  return waitForDriverCondition(op, checkFn, timeoutMs, events);
}

export function driverIsProtectedCell(
  driver: MineflayerDriverHost,
  pos: Vec3Like,
  dimension: string | null | undefined,
) {
  return isDriverProtectedCell(driver, pos, dimension);
}

export function driverHasPendingDoorOrPrepared(
  driver: MineflayerDriverHost,
  k: string,
  { includePrepared = true, ignorePreparedPacket = null }: { includePrepared?: boolean; ignorePreparedPacket?: unknown } = {},
) {
  const ignoreOwnPrepared = ignorePreparedPacket != null && driver.prepared?.packet === ignorePreparedPacket;
  const prep = (includePrepared && !ignoreOwnPrepared) ? driver.prepared : null;
  const prepPos = prep?.packet?.pos ?? prep?.pos;
  const mem = driver.session?.navigationMemory;
  const dim = driver.session?.bot?.game?.dimension ?? driver.session?.dimension ?? 'overworld';
  return Boolean(
    (mem?.pendingDoors?.has(k) && (mem.epoch == null || mem.epoch === driver.epoch) && (!mem.dimension || mem.dimension === dim)) ||
    ((prep?.cells?.some((p) => key(p) === k) || (prepPos && key(prepPos) === k)) &&
      (prep?.packet?.epoch == null || prep.packet.epoch === driver.epoch)),
  );
}

export function driverHasActiveNavFences(
  driver: MineflayerDriverHost,
  { includePrepared = true, ignorePreparedPacket = null }: { includePrepared?: boolean; ignorePreparedPacket?: unknown } = {},
): boolean {
  if (typeof driver.verifier?.hasActiveNavFences === 'function') {
    if (driver.verifier.hasActiveNavFences()) return true;
  } else if (typeof driver.verifier?.isGeometryUncertain === 'function' || (driver.verifier?.uncertainCells?.size ?? 0) > 0) {
    return true;
  }
  const mem = driver.session?.navigationMemory;
  if (mem?.pendingDoors?.size) return true;
  if (includePrepared && driver.prepared) {
    const ignoreOwnPrepared = ignorePreparedPacket != null && driver.prepared?.packet === ignorePreparedPacket;
    if (!ignoreOwnPrepared) return true;
  }
  return false;
}

export function driverIsNavBlockedCell(driver: DriverWorldHost, k: string, opts: CellFenceArg = {}) {
  const skipActivePlaceGeo = Boolean(
    driver._inGenericPlaceDepth > 0 &&
    !driver.verifier?.uncertainCells?.has(k) &&
    !((driver.session?.activeDigKeys?.get(k) ?? 0) > 0),
  );
  return Boolean(
    (!skipActivePlaceGeo && driver.verifier?.isGeometryUncertain?.(k)) ||
    driver.verifier?.uncertainCells?.has(k) ||
    driver._hasPendingDoorOrPrepared(k, opts),
  );
}

export function driverIsWriteFencedCell(driver: DriverWorldHost, k: string, opts: CellFenceArg = {}) {
  return Boolean(
    driver.verifier?.isWriteLocked?.(k) ||
    driver.isNavBlockedCell(k, opts),
  );
}

export function createDriverGeometrySetFacade(driver: MineflayerDriverHost): UnknownRecord {
  const manualKeys = new Set<string>();
  return {
    _manualKeys: manualKeys,
    add(k: string) {
      manualKeys.add(k);
      driver.verifier?.markGeometryUncertain?.(k, { epoch: driver.epoch, ttlMs: Infinity });
      return this;
    },
    has(k: string) {
      return Boolean(driver.verifier?.isGeometryUncertain?.(k));
    },
    delete(k: string) {
      manualKeys.delete(k);
      return Boolean(driver.verifier?.confirmGeometryCell?.(k));
    },
    clear() {
      for (const k of [...manualKeys]) {
        if (!driver.verifier?.isWriteLocked?.(k)) {
          driver.verifier?.confirmGeometryCell?.(k);
        }
      }
      manualKeys.clear();
    },
    purgeColumn(cx: number, cz: number) {
      for (const k of [...manualKeys]) {
        if (driver.verifier?.isWriteLocked?.(k)) continue;
        const first = k.indexOf(',');
        const last = k.lastIndexOf(',');
        if (first < 0 || last <= first) continue;
        const x = Number(k.slice(0, first));
        const z = Number(k.slice(last + 1));
        if (Math.floor(x / 16) === cx && Math.floor(z / 16) === cz) {
          manualKeys.delete(k);
          driver.verifier?.confirmGeometryCell?.(k);
        }
      }
    },
    [Symbol.iterator]() {
      return [...manualKeys].filter(k => Boolean(driver.verifier?.isGeometryUncertain?.(k)))[Symbol.iterator]();
    },
  };
}

export function buildDriverSlotSnapshot(driver: MineflayerDriverHost) {
  const slots = Array.from({ length: OFFHAND_SLOT + 1 }, (_, slot) => {
    const item = driver.ledger.item(slot);
    return item ? { ...structuredClone(item), slot } : null;
  });
  return {
    epoch: driver.epoch,
    inventorySeq: driver.ledger.seq,
    slots,
    dimension: driver.session?.bot?.game?.dimension ?? null,
    stale: driver.ledger.inventoryStateStale,
  };
}

export function driverScanAround(driver: DriverWorldHost, opts: UnknownRecord = {}) {
  return scanAround(driver, {
    ...opts,
    isCellUncertain: opts?.isCellUncertain ?? ((k: string) => driver.isNavBlockedCell(k)),
  });
}

export function driverBedWorks(driver: MineflayerDriverHost) {
  const s = driver.session;
  if (!s) return true;
  if (s.dimensionMeta && typeof s.dimensionMeta.bedWorks === 'boolean') return s.dimensionMeta.bedWorks;
  if (s.ultrawarm === true) return false;
  const dim = s.bot?.game?.dimension ?? s.dimensionType ?? null;
  if (dim === 'the_nether' || dim === 'the_end') return false;
  return true;
}

export function driverRespawnAnchorWorks(driver: MineflayerDriverHost) {
  const s = driver.session;
  if (!s) return false;
  if (s.dimensionMeta && typeof s.dimensionMeta.respawnAnchorWorks === 'boolean') return s.dimensionMeta.respawnAnchorWorks;
  const rawDim = s.bot?.game?.dimension ?? s.dimensionType ?? s.dimension ?? null;
  const dim = typeof rawDim === 'string' ? rawDim.replace(/^minecraft:/, '') : null;
  return dim === 'the_nether';
}

export function driverItemCooldownRemainingMs(driver: MineflayerDriverHost, itemName: string, now = Date.now()) {
  const s = driver.session;
  if (!s || !itemName) return 0;
  const clean = String(itemName).replace(/^minecraft:/, '');
  let until = s.itemCooldowns?.get(clean) ?? 0;
  if (clean === 'shield' && Number.isFinite(s.shieldDisabledUntil)) {
    until = Math.max(until, s.shieldDisabledUntil);
  }
  return Math.max(0, until - now);
}

export function driverIsUltrawarm(driver: MineflayerDriverHost) {
  const s = driver.session;
  if (!s) return null;
  const raw = s.ultrawarm;
  if (typeof raw === 'boolean') return raw;
  if (raw && typeof raw === 'object' && typeof raw.ultrawarm === 'boolean') return raw.ultrawarm;
  if (typeof s.dimensionMeta?.ultrawarm === 'boolean') return s.dimensionMeta.ultrawarm;
  const rawDim = s.bot?.game?.dimension ?? s.dimensionType ?? s.dimension ?? null;
  if (typeof rawDim === 'string') {
    const dim = rawDim.replace(/^minecraft:/, '');
    if (dim === 'the_nether') return true;
    if (dim === 'overworld' || dim === 'the_end') return false;
  }
  return null;
}

export function driverKnownContainers(driver: MineflayerDriverHost, radius = 32, origin: Vec3Like | null = null): UnknownRecord[] {
  const s = driver.session;
  const bot = s?.bot;
  if (!bot?.entity?.position || !driver.containerMemory) return [];
  const base = origin ?? xyz(bot.entity.position);
  const dim = bot.game?.dimension ?? s?.dimension ?? 'overworld';
  return driver.containerMemory.query(radius, base, { epoch: driver.epoch, dimension: dim, includeStale: true })
    .filter((rec) => isContainerMemoryRecordAllowed(driver, rec))
    .map(rec => ({
      pos: rec.canonicalPos,
      ...(rec.partnerPos && { partnerPos: rec.partnerPos }),
      containerType: rec.containerType,
      title: rec.title,
      stale: rec.stale,
      updatedAt: rec.updatedAt,
      items: rec.slots
        .map((slotItem, slotIndex) => (slotItem ? { slot: slotIndex, name: slotItem.name, count: slotItem.count ?? 1 } : null))
        .filter(Boolean),
    }));
}

export function driverHarvestToolPolicy(driver: MineflayerDriverHost, raw: BlockLike | null | undefined, bot: MineflayerBotLike = driver.bot) {
  if (!raw) return { requireHarvestTool: false, harvestToolNames: null as Set<string> | null };
  const name = raw.name ? normalize(raw.name) : null;
  const botDef = name ? (bot.registry?.blocksByName?.[raw.name] ?? bot.registry?.blocksByName?.[name]) : null;
  const mcDef = name ? driver.data.blocksByName?.[name] : null;
  const desc = driver.terrain().describe(raw);
  if (desc.isFoliageObstacle || desc.isSoftCover) {
    return { requireHarvestTool: false, harvestToolNames: null as Set<string> | null };
  }
  const botHarvestTools = asRecord(botDef?.harvestTools);
  const mcHarvestTools = asRecord(mcDef?.harvestTools);
  const harvestTools = botHarvestTools ?? mcHarvestTools;
  const bareCanHarvest = typeof raw.canHarvest === 'function' ? Boolean(raw.canHarvest(null)) : !harvestTools;
  const requireHarvestTool = Boolean(harvestTools) || !bareCanHarvest;
  let harvestToolNames: Set<string> | null = null;
  if (requireHarvestTool && !botHarvestTools && mcHarvestTools) {
    harvestToolNames = new Set<string>();
    for (const tid of Object.keys(mcHarvestTools)) {
      const itemName = asString(driver.data.items?.[Number(tid)]?.name);
      if (itemName) harvestToolNames.add(itemName);
    }
  }
  return { requireHarvestTool, harvestToolNames };
}

export function buildDriverToolSnapshot(driver: MineflayerDriverHost, scope: UnknownRecord = {}): UnknownRecord {
  const bot = driver.bot;
  const items: SlotItemLike[] = [];
  for (let slot = 9; slot <= 45; slot++) {
    const ledgerItem = driver.ledger.item(slot);
    if (!ledgerItem || !ledgerItem.name) continue;
    const botItem = bot.inventory?.slots?.[slot];
    const matchBot = botItem && botItem.name === ledgerItem.name ? botItem : null;
    const def = bot.registry?.itemsByName?.[ledgerItem.name] ?? driver.data.itemsByName?.[ledgerItem.name];
    const defId = asNumber(def?.id);
    const defMaxDur = asNumber(def?.maxDurability);
    items.push({
      slot,
      name: ledgerItem.name,
      count: ledgerItem.count,
      type: matchBot ? (matchBot.type ?? defId ?? undefined) : (defId ?? undefined),
      durabilityUsed: matchBot ? matchBot.durabilityUsed : undefined,
      maxDurability: matchBot ? matchBot.maxDurability : (defMaxDur ?? undefined),
      nbt: matchBot ? matchBot.nbt : undefined,
      enchants: matchBot ? matchBot.enchants : undefined,
    });
  }
  return buildToolSnapshot({
    scope,
    epoch: driver.epoch,
    dimension: bot.game?.dimension ?? driver.session?.dimension ?? 'overworld',
    inventorySeq: driver.ledger.seq,
    heldSlot: handSlot(bot),
    items,
    totals: driver.ledger.totals(),
    foodsByName: driver.data.foodsByName ?? {},
    mcData: driver.data,
    foodLevel: bot.food ?? 20,
    foodSaturation: bot.foodSaturation ?? null,
    entityEffects: bot.entity?.effects ?? null,
  });
}

export function driverResolveExcludedDropPositions(driver: MineflayerDriverHost) {
  const s = driver.session;
  const ids = s?.excludedDropIds;
  if (!s || !ids?.size) return [];
  const entities = s.bot?.entities;
  const tracked = s.trackedDrops;
  const out: Array<{ id: number; x: number; y: number; z: number; pos: Vec3Like }> = [];
  for (const id of ids) {
    const live = entities?.[id];
    const trackedPos = tracked?.get(id)?.pos;
    const rawPos = (live && live.isValid !== false && live.position)
      ? live.position
      : (isVec3Like(trackedPos) ? trackedPos : null);
    if (!rawPos || !Number.isFinite(rawPos.x) || !Number.isFinite(rawPos.y) || !Number.isFinite(rawPos.z)) continue;
    const p: Vec3Like = { x: Number(rawPos.x), y: Number(rawPos.y), z: Number(rawPos.z) };
    out.push({ id, x: p.x, y: p.y, z: p.z, pos: p });
  }
  return out;
}

export function driverObservedBlock(driver: DriverWorldHost, pos: Vec3Like) {
  const k = key(pos);
  const t = driver.terrain().at(pos);
  if (!t.loaded || driver.isNavBlockedCell(k)) return null;
  return { epoch: driver.epoch, pos, state: t.isAir ? 'air' : t.name, stateId: t.stateId, properties: t.properties };
}

export function driverIsPassable(driver: MineflayerDriverHost, pos: Vec3Like) {
  const b = driver.rawBlock(pos);
  return !!b && !b.solid && b.boundingBox === 'empty' && !['water', 'lava', 'fire', 'soul_fire'].includes(normalize(b.name));
}

export function driverBlocksSight(driver: MineflayerDriverHost, pos: Vec3Like) {
  const b = driver.rawBlock(pos);
  return !b || b.boundingBox === 'block';
}

export function driverIsFullBlock(driver: MineflayerDriverHost, name: string) {
  const collision = driver.data.blockCollisionShapes;
  const blockTable = collision?.blocks;
  const shapeTable = collision?.shapes;
  if (!blockTable || !shapeTable) return false;
  const id = blockTable[name];
  const full = (i: number) => {
    const shapes = shapeTable[i];
    return shapes?.length === 1 && shapes[0].every((v, k) => v === (k < 3 ? 0 : 1));
  };
  if (id === undefined) return false;
  return typeof id === 'number' ? full(id) : id.every(full);
}
