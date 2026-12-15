import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX, isFuelItem } from '../../contracts/index.js';
import { diffSlotSnapshots, playerWindowSlot, type SlotDiffEntry } from '../inventory/player-slots.js';
import { itemVariantKey, resolveMaxStackSize, STORAGE_SLOTS_END, STORAGE_SLOTS_START } from '../inventory/capacity.js';
import { isHighValueEnchanted, makeItemRef, verifyItemRef } from '../inventory/item-ref.js';
import { check as checkSignal, error, wholeNotSent } from '../world/driver-helpers.js';
import {
  buildRevokedWindowSnapshot,
  checkOpenedContainerPolicy,
  type WindowPolicyDriverLike,
} from './window-policy-guard.js';
import {
  asRecord,
  type ConnectedMineflayerBotLike,
  type MinecraftDataLike,
  type OperationContextLike,
  type SlotItemLike,
  type UnknownRecord,
  type Vec3Like,
  type WindowLike,
} from '../protocol/types.js';

const MAX_WINDOW_TITLE_LEN = 128;

interface WindowMutationRecordLike {
  markInput?(): void;
  beginMutation?(meta?: UnknownRecord): unknown;
  confirmMutation?(handle: unknown): void;
  rejectMutation?(handle: unknown, reason?: string): void;
}

interface WindowOpLike extends OperationContextLike {
  bot: ConnectedMineflayerBotLike;
  epoch: number;
  signal: AbortSignal;
  guard: () => void;
  wait?<T>(p: Promise<T> | T): Promise<Awaited<T>>;
  _dispatched?: boolean;
  markDispatched?(): void;
  markFirstInput?(): void;
  mutationRecord?: WindowMutationRecordLike;
}

interface WindowPinLike {
  blocked?: boolean;
  sent?: boolean;
  [key: string]: unknown;
}

interface WindowScopeLike {
  slot(index: number): SlotItemLike | null;
  cursor(): SlotItemLike | null;
  valid(): boolean;
  initialized(): boolean;
  sent?: boolean;
  [key: string]: unknown;
}

interface WindowLedgerCurrentLike {
  id?: number;
  window?: WindowLike | null;
  generation?: number;
  properties?: Iterable<[string | number, unknown]>;
  containerSlots?: Array<SlotItemLike | null | undefined>;
  cursor?: SlotItemLike | null;
}

interface WindowLedgerLike {
  seq: number;
  windowGeneration: number;
  inventoryStateStale?: boolean;
  current?: WindowLedgerCurrentLike | null;
  slots: Map<number, SlotItemLike>;
  craftingSlots: Map<number, SlotItemLike>;
  armorSlots: Map<number, SlotItemLike>;
}

interface WindowSessionLike {
  bot?: ConnectedMineflayerBotLike;
  ended?: boolean;
  slotReceipt: number;
  playerCursor?: SlotItemLike | UnknownRecord | null;
  activeWindowClick?: UnknownRecord | null;
  activeSyncWindow?: WindowLike | UnknownRecord | null;
  lastOpenedContainer?: {
    epoch?: number;
    windowId?: unknown;
    generation?: number | null;
    pos?: Vec3Like;
    partnerPos?: Vec3Like | null;
    dimension?: string | null;
    block?: unknown;
  } | null;
}

interface WindowDriverLike extends WindowPolicyDriverLike {
  epoch: number;
  data?: MinecraftDataLike;
  ledger: WindowLedgerLike;
  session?: WindowSessionLike | null;
  operation<T = unknown>(
    ctx: OperationContextLike | null | undefined,
    fn: (op: WindowOpLike) => T,
    cap?: string | null,
    target?: unknown
  ): Promise<Awaited<T>>;
  _recordOpenedContainerSnapshot?(s: WindowSessionLike | null | undefined): unknown;
  craft?(args: { item: string; count: number; useTable: boolean }, ctx: UnknownRecord): Promise<UnknownRecord & { partial?: boolean }>;
  inventoryWindow(window: WindowLike | null | undefined, op: OperationContextLike): UnknownRecord;
  inventoryReady?(scope: WindowScopeLike): Promise<boolean>;
  inventoryEvidence?(scope: WindowScopeLike, check: () => boolean, timeoutMs?: number): Promise<boolean>;
  inventoryWaitMs(op: OperationContextLike, maximum?: number): number;
  moveInventoryStack?(
    scope: WindowScopeLike,
    from: number,
    to: number,
    count: number,
    source: SlotItemLike | null,
    target: SlotItemLike | null
  ): Promise<unknown>;
  withPinnedWindowClick?(scope: UnknownRecord, fn: (pin: UnknownRecord) => unknown): Promise<unknown>;
  closeWindowSafely(s: WindowSessionLike | null | undefined, bot: ConnectedMineflayerBotLike, win: WindowLike | null | undefined): boolean;
  syncPlayerInventory?(op: OperationContextLike, ready?: (() => boolean) | null, timeoutMs?: number): Promise<void>;
}

export interface ItemRefSnapshot {
  slot: number;
  itemId: string;
  [key: string]: unknown;
}

export interface SnapshotSlotEntry {
  slot: number;
  windowSlot?: number | null;
  name?: string;
  count?: number;
  stackSize: number;
  itemRef: ItemRefSnapshot | null;
  [key: string]: unknown;
}

interface RecipePlanResult {
  error?: string;
  cells?: Array<string | null>;
  expectedYield?: number;
  needed?: Map<string, number>;
}

function waitOp<T>(op: WindowOpLike, value: Promise<T> | T): Promise<Awaited<T>> {
  return op.wait ? op.wait(value) : (Promise.resolve(value) as Promise<Awaited<T>>);
}

function runResolveMaxStackSize(itemOrName: SlotItemLike | string | undefined, data: MinecraftDataLike | null | undefined): number {
  return resolveMaxStackSize(itemOrName ?? null, data ?? null);
}

function sanitizeWindowTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, '').trim();
  return cleaned.length > MAX_WINDOW_TITLE_LEN ? cleaned.slice(0, MAX_WINDOW_TITLE_LEN) : cleaned;
}

function blocked(reason: string, extra: UnknownRecord = {}) {
  return { status: 'blocked', dispatch: 'notSent', effects: FX.CONFIRMED, reason, ...extra };
}

function unknownCursor(reason = 'cursor_unknown', extra: UnknownRecord = {}) {
  return { status: 'unconfirmed', effects: FX.UNKNOWN, reason, cursorUnknown: true, ...extra };
}

function isShulkerWindow(win: WindowLike | null | undefined): boolean {
  return /shulker/i.test(String(win?.type ?? ''));
}

function isShulkerBoxItem(item: SlotItemLike | null | undefined): boolean {
  const name = item?.name;
  return typeof name === 'string' && (name === 'shulker_box' || name.endsWith('_shulker_box'));
}

function classifyWindowSlots(
  win: WindowLike | null | undefined,
  isPlayerInventory: boolean,
  totalSlots: number,
  inventoryStart: number
) {
  const type = win?.type ? String(win.type).replace(/^minecraft:/, '').toLowerCase() : 'player';
  const resultSlot = inferCraftingResultSlot(win, isPlayerInventory);
  const slots: Array<{ slot: number; zone: string; writable: boolean; takeOnly: boolean; accepts: string[] }> = [];
  for (let i = 0; i < totalSlots; i++) {
    let zone = 'container';
    let writable = true;
    let takeOnly = false;
    let accepts = ['any'];
    if (isPlayerInventory) {
      if (i === 0) { zone = 'output'; writable = false; takeOnly = true; accepts = ['none']; }
      else if (i >= 1 && i <= 4) { zone = 'crafting_grid'; accepts = ['any']; }
      else if (i === 5) { zone = 'armor'; accepts = ['helmet']; }
      else if (i === 6) { zone = 'armor'; accepts = ['chestplate']; }
      else if (i === 7) { zone = 'armor'; accepts = ['leggings']; }
      else if (i === 8) { zone = 'armor'; accepts = ['boots']; }
      else if (i >= 9 && i <= 35) { zone = 'storage'; accepts = ['any']; }
      else if (i >= 36 && i <= 44) { zone = 'hotbar'; accepts = ['any']; }
      else if (i === 45) { zone = 'offhand'; accepts = ['any']; }
    } else if (i >= inventoryStart) {
      zone = i >= inventoryStart + 27 ? 'hotbar' : 'storage';
      accepts = ['any'];
    } else if (/crafting/.test(type)) {
      if (i === 0) { zone = 'output'; writable = false; takeOnly = true; accepts = ['none']; }
      else { zone = 'crafting_grid'; accepts = ['any']; }
    } else if (/(furnace|blast_furnace|smoker)/.test(type)) {
      if (i === 0) { zone = 'input'; accepts = ['smeltable']; }
      else if (i === 1) { zone = 'fuel'; accepts = ['fuel']; }
      else if (i === 2) { zone = 'output'; writable = false; takeOnly = true; accepts = ['none']; }
    } else if (/brewing/.test(type)) {
      if (i <= 2) { zone = 'bottle'; accepts = ['potion']; }
      else if (i === 3) { zone = 'input'; accepts = ['any']; }
      else if (i === 4) { zone = 'fuel'; accepts = ['blaze_powder']; }
    } else if (/(anvil|grindstone|cartography|merchant|villager)/.test(type)) {
      if (i <= 1) { zone = 'input'; accepts = ['any']; }
      else { zone = 'output'; writable = false; takeOnly = true; accepts = ['none']; }
    } else if (/smithing/.test(type)) {
      const outIdx = inventoryStart >= 4 ? 3 : 2;
      if (i === outIdx) { zone = 'output'; writable = false; takeOnly = true; accepts = ['none']; }
      else { zone = 'input'; accepts = ['any']; }
    } else if (/stonecutter/.test(type)) {
      if (i === 0) { zone = 'input'; accepts = ['any']; }
      else { zone = 'output'; writable = false; takeOnly = true; accepts = ['none']; }
    } else if (/enchant/.test(type)) {
      if (i === 0) { zone = 'input'; accepts = ['any']; }
      else if (i === 1) { zone = 'fuel'; accepts = ['lapis_lazuli']; }
    } else if (/loom/.test(type)) {
      if (i <= 2) { zone = 'input'; accepts = ['any']; }
      else { zone = 'output'; writable = false; takeOnly = true; accepts = ['none']; }
    } else if (i === resultSlot) {
      zone = 'output'; writable = false; takeOnly = true; accepts = ['none'];
    }
    slots.push({ slot: i, zone, writable, takeOnly, accepts });
  }
  return slots;
}

function itemMatchesSlotAccepts(item: { name?: string } | null | undefined, accepts: string[]): boolean {
  if (!item?.name || !Array.isArray(accepts)) return false;
  if (accepts.includes('none')) return false;
  if (accepts.includes('any') || accepts.includes('smeltable')) return true;
  const n = item.name;
  for (const rule of accepts) {
    if (rule === 'helmet' && (n.endsWith('_helmet') || n === 'turtle_helmet' || n === 'carved_pumpkin')) return true;
    if (rule === 'chestplate' && (n.endsWith('_chestplate') || n === 'elytra')) return true;
    if (rule === 'leggings' && n.endsWith('_leggings')) return true;
    if (rule === 'boots' && n.endsWith('_boots')) return true;
    if (rule === 'fuel' && isFuelItem(n)) return true;
    if (rule === 'blaze_powder' && n === 'blaze_powder') return true;
    if (rule === 'lapis_lazuli' && n === 'lapis_lazuli') return true;
    if (rule === 'potion' && (n.includes('potion') || n === 'glass_bottle')) return true;
  }
  return false;
}

function resolveRecipeGrid(
  driver: WindowDriverLike,
  targetItem: string,
  gridDim: number,
  explicitRecipe: unknown,
  availableCounts: Map<string, number>
): RecipePlanResult {
  const maxCells = gridDim * gridDim;
  if (Array.isArray(explicitRecipe)) {
    if (explicitRecipe.length === 9 && gridDim < 3) return { error: 'requires_crafting_table' };
    const cells: Array<string | null> = new Array<string | null>(maxCells).fill(null);
    const asOptStr = (v: unknown): string | null => (typeof v === 'string' ? v : null);
    if (explicitRecipe.length === 4 && gridDim === 3) {
      cells[0] = asOptStr(explicitRecipe[0]);
      cells[1] = asOptStr(explicitRecipe[1]);
      cells[3] = asOptStr(explicitRecipe[2]);
      cells[4] = asOptStr(explicitRecipe[3]);
    } else {
      for (let i = 0; i < Math.min(maxCells, explicitRecipe.length); i++) cells[i] = asOptStr(explicitRecipe[i]);
    }
    return { cells, expectedYield: 1 };
  }
  const data = driver.data;
  const itemMeta = data?.itemsByName?.[targetItem];
  const itemMetaId = itemMeta?.id;
  if (!itemMeta || (typeof itemMetaId !== 'number' && typeof itemMetaId !== 'string')) return { error: 'unknown_recipe' };
  const recipes = data?.recipes?.[itemMetaId];
  if (!Array.isArray(recipes) || !recipes.length) return { error: 'no_recipe' };

  const resolveItemName = (raw: unknown): string | null => {
    if (raw === null || raw === undefined) return null;
    const rawRec = asRecord(raw);
    const id = rawRec ? rawRec.id : raw;
    if (typeof id !== 'number') return null;
    const itemName = data.items?.[id]?.name;
    return typeof itemName === 'string' ? itemName : null;
  };

  let needsTableOnly = false;
  let bestCandidate: { cells: Array<string | null>; expectedYield: number; needed: Map<string, number>; maxReps: number } | null = null;
  for (const rawRecipe of recipes) {
    const r = asRecord(rawRecipe);
    if (!r) continue;
    const cells: Array<string | null> = new Array<string | null>(maxCells).fill(null);
    if (Array.isArray(r.inShape)) {
      const h = r.inShape.length;
      const w = Math.max(0, ...r.inShape.map((row) => (Array.isArray(row) ? row.length : 0)));
      if (h > gridDim || w > gridDim) { needsTableOnly = true; continue; }
      let invalid = false;
      for (let row = 0; row < h; row++) {
        const rowArr = Array.isArray(r.inShape[row]) ? (r.inShape[row] as unknown[]) : [];
        for (let col = 0; col < rowArr.length; col++) {
          const cellVal = rowArr[col];
          if (cellVal === null || cellVal === undefined) continue;
          const name = resolveItemName(cellVal);
          if (!name) { invalid = true; break; }
          cells[row * gridDim + col] = name;
        }
        if (invalid) break;
      }
      if (invalid) continue;
    } else if (Array.isArray(r.ingredients)) {
      if (r.ingredients.length > maxCells) { needsTableOnly = true; continue; }
      let invalid = false;
      for (let i = 0; i < r.ingredients.length; i++) {
        const name = resolveItemName(r.ingredients[i]);
        if (!name) { invalid = true; break; }
        cells[i] = name;
      }
      if (invalid) continue;
    } else {
      continue;
    }
    const needed = new Map<string, number>();
    for (const c of cells) {
      if (c) needed.set(c, (needed.get(c) ?? 0) + 1);
    }
    if (needed.size === 0) continue;
    let maxReps = Infinity;
    for (const [name, qty] of needed) {
      const avail = availableCounts.get(name) ?? 0;
      maxReps = Math.min(maxReps, Math.floor(avail / qty));
    }
    const resultRec = asRecord(r.result);
    const resultCount = typeof resultRec?.count === 'number' ? resultRec.count : 1;
    if (maxReps >= 1 && (!bestCandidate || maxReps > bestCandidate.maxReps)) {
      bestCandidate = { cells, expectedYield: resultCount, needed, maxReps };
    }
  }
  if (bestCandidate) {
    return { cells: bestCandidate.cells, expectedYield: bestCandidate.expectedYield, needed: bestCandidate.needed };
  }
  return { error: needsTableOnly ? 'requires_crafting_table' : 'missing_ingredients' };
}

function resolveWindowState(driver: WindowDriverLike) {
  const bot = driver.session?.bot;
  const win = bot?.currentWindow ?? null;
  const current = driver.ledger.current;
  const isPlayerInventory = !win;
  const id = win ? win.id : 0;
  const type = win?.type ? String(win.type).replace(/^minecraft:/, '') : 'player';
  const epoch = driver.epoch ?? 0;
  const containerRev = driver.ledger.seq ?? 0;
  const properties = current?.properties ? Object.fromEntries(current.properties) : {};
  const containerSlots: SnapshotSlotEntry[] = current?.containerSlots
    ? current.containerSlots
        .map((s, slot): SnapshotSlotEntry | null => (s ? {
          ...structuredClone(s),
          slot,
          stackSize: s.stackSize ?? runResolveMaxStackSize(s.name, driver.data),
          itemRef: makeItemRef(s, { epoch, containerRev, windowId: id, slot, registryData: driver.data }) as ItemRefSnapshot | null,
        } : null))
        .filter((x): x is SnapshotSlotEntry => x !== null)
    : [];
  const inventoryStart = win?.inventoryStart ?? STORAGE_SLOTS_START;
  const playerSlots: SnapshotSlotEntry[] = [...driver.ledger.slots.entries()].map(([slot, entry]) => {
    const windowSlot = playerWindowSlot(slot, inventoryStart, !isPlayerInventory);
    return {
      ...structuredClone(entry),
      stackSize: entry.stackSize ?? runResolveMaxStackSize(entry.name, driver.data),
      slot,
      windowSlot,
      itemRef: makeItemRef(entry, {
        epoch,
        containerRev,
        windowId: isPlayerInventory ? 0 : id,
        slot: isPlayerInventory ? slot : windowSlot,
        registryData: driver.data,
      }) as ItemRefSnapshot | null,
    };
  });
  const craftingSlots: SnapshotSlotEntry[] = isPlayerInventory
    ? [...driver.ledger.craftingSlots.entries()].map(([slot, entry]) => ({
        ...structuredClone(entry),
        slot,
        stackSize: entry.stackSize ?? runResolveMaxStackSize(entry.name, driver.data),
        itemRef: makeItemRef(entry, { epoch, containerRev, windowId: 0, slot, registryData: driver.data }) as ItemRefSnapshot | null,
      }))
    : [];
  const armorSlots: SnapshotSlotEntry[] = [...driver.ledger.armorSlots.entries()].map(([slot, entry]) => ({
    ...structuredClone(entry),
    slot,
    stackSize: entry.stackSize ?? runResolveMaxStackSize(entry.name, driver.data),
    itemRef: makeItemRef(entry, { epoch, containerRev, windowId: 0, slot, registryData: driver.data }) as ItemRefSnapshot | null,
  }));
  const cursor = (win ? current?.cursor : driver.session?.playerCursor) ?? null;
  const lastOpened = driver.session?.lastOpenedContainer ?? null;
  const partnerPos =
    win &&
    lastOpened &&
    lastOpened.epoch === driver.epoch &&
    lastOpened.windowId === id &&
    lastOpened.generation != null &&
    lastOpened.generation === driver.ledger.windowGeneration &&
    lastOpened.partnerPos
      ? { ...lastOpened.partnerPos }
      : null;

  return {
    epoch: driver.epoch,
    windowGeneration: driver.ledger.windowGeneration,
    containerRev,
    isPlayerInventory,
    id,
    type,
    title: sanitizeWindowTitle(win?.title),
    slotCount: win ? (win.slots?.length ?? 0) : 46,
    inventoryStart,
    inventoryStateStale: Boolean(driver.ledger.inventoryStateStale),
    ...(partnerPos ? { partnerPos } : {}),
    properties,
    containerSlots,
    playerSlots,
    craftingSlots,
    armorSlots,
    cursor: cursor ? structuredClone(cursor) : null,
  };
}

function buildContainerReceiptEvidence(
  driver: WindowDriverLike,
  win: WindowLike | null | undefined,
  bot: ConnectedMineflayerBotLike,
  windowId: number,
  changedSlots: SlotDiffEntry[] | null | undefined
) {
  if (!win || win === bot.inventory || !Array.isArray(changedSlots) || changedSlots.length === 0) return null;
  const lastOpened = driver.session?.lastOpenedContainer ?? null;
  if (
    !lastOpened ||
    lastOpened.epoch !== driver.epoch ||
    lastOpened.windowId !== windowId ||
    lastOpened.generation == null ||
    lastOpened.generation !== driver.ledger.windowGeneration ||
    !lastOpened.pos
  ) {
    return null;
  }
  const invStart = typeof win.inventoryStart === 'number' ? win.inventoryStart : 0;
  if (invStart <= 0) return null;
  const netByItem: Record<string, number> = {};
  for (const diff of changedSlots) {
    if (!Number.isSafeInteger(diff?.slot) || diff.slot < 0 || diff.slot >= invStart) continue;
    const afterName = diff.after?.name ?? null;
    const beforeName = diff.before?.name ?? null;
    const afterCnt = Number(diff.after?.count) || 0;
    const beforeCnt = Number(diff.before?.count) || 0;
    if (beforeName && beforeCnt > 0) {
      netByItem[beforeName] = (netByItem[beforeName] ?? 0) - beforeCnt;
    }
    if (afterName && afterCnt > 0) {
      netByItem[afterName] = (netByItem[afterName] ?? 0) + afterCnt;
    }
  }
  const deltaByItem: Record<string, number> = {};
  for (const [name, net] of Object.entries(netByItem)) {
    if (net > 0) deltaByItem[name] = net;
  }
  if (Object.keys(deltaByItem).length === 0) return null;
  const pos = { x: Math.floor(lastOpened.pos.x), y: Math.floor(lastOpened.pos.y), z: Math.floor(lastOpened.pos.z) };
  const dimension = lastOpened.dimension ?? bot.game?.dimension ?? 'overworld';
  return {
    containerKey: `${dimension}|${pos.x},${pos.y},${pos.z}`,
    containerPos: pos,
    dimension,
    containerDelta: deltaByItem,
  };
}

/**
 * Pure read-only snapshot of the current player or open container/workstation window.
 */
export function inspectWindow(driver: WindowDriverLike) {
  const revoked = checkOpenedContainerPolicy(driver);
  const state = resolveWindowState(driver);
  if (!revoked.allowed) return buildRevokedWindowSnapshot(state, revoked);
  if (!state.isPlayerInventory && typeof driver._recordOpenedContainerSnapshot === 'function') {
    driver._recordOpenedContainerSnapshot(driver.session);
  }
  return state;
}

function captureScopedSlots(scope: WindowScopeLike, slots: Iterable<number>): Map<number, SlotItemLike> {
  const map = new Map<number, SlotItemLike>();
  for (const i of slots) {
    const item = scope.slot(i);
    if (item) map.set(i, item);
  }
  return map;
}

function stacksBalance(
  beforeSlot: SlotItemLike | null | undefined,
  beforeCursor: SlotItemLike | null | undefined,
  afterSlot: SlotItemLike | null | undefined,
  afterCursor: SlotItemLike | null | undefined
): boolean {
  const before = [beforeSlot, beforeCursor], after = [afterSlot, afterCursor];
  const count = (list: Array<SlotItemLike | null | undefined>, item: SlotItemLike) =>
    list.reduce((sum, s) => sum + (sameItemType(s, item) ? (s?.count ?? 0) : 0), 0);
  return [...before, ...after].every(item => !item || count(before, item) === count(after, item));
}

function sameItemType(a: SlotItemLike | null | undefined, b: SlotItemLike | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.name && b.name) return itemVariantKey(a) === itemVariantKey(b);
  return (a.name ?? null) === (b.name ?? null) && (a.itemId ?? null) === (b.itemId ?? null) && (a.damage ?? null) === (b.damage ?? null);
}

function sameCursorOrNull(a: SlotItemLike | null | undefined, b: SlotItemLike | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.count === b.count && sameItemType(a, b);
}

function tookCraftingOutput(
  beforeSlot: SlotItemLike | null | undefined,
  beforeCursor: SlotItemLike | null | undefined,
  afterSlot: SlotItemLike | null | undefined,
  cursor: SlotItemLike | null | undefined
): boolean {
  return Boolean(
    beforeSlot && cursor && sameItemType(cursor, beforeSlot) &&
    (!beforeCursor || sameItemType(beforeCursor, beforeSlot)) &&
    (cursor.count ?? 0) === (beforeCursor?.count ?? 0) + (beforeSlot.count ?? 0) &&
    (!afterSlot || sameCursorOrNull(afterSlot, beforeSlot))
  );
}

function assertWindowHandleMatches(driver: WindowDriverLike, win: WindowLike | null | undefined, args: UnknownRecord): boolean {
  if (args.windowId !== undefined) {
    const actualId = win ? win.id : 0;
    if (args.windowId !== actualId) return false;
  }
  if (args.generation !== undefined && args.generation !== driver.ledger.windowGeneration) {
    return false;
  }
  return true;
}

export function inferCraftingResultSlot(win: WindowLike | null | undefined, isPlayerInv: boolean): number {
  if (typeof win?.craftingResultSlot === 'number' && Number.isInteger(win.craftingResultSlot)) return win.craftingResultSlot;
  if (isPlayerInv) return 0;
  const type = String(win?.type ?? '');
  if (/crafting/i.test(type)) return 0;
  if (/stonecutter/i.test(type)) return 1;
  if (/smithing/i.test(type)) return typeof win?.inventoryStart === 'number' && Number.isInteger(win.inventoryStart) && win.inventoryStart >= 4 ? 3 : 2;
  if (/(furnace|blast_furnace|smoker|anvil|grindstone|merchant|villager|cartography)/i.test(type)) return 2;
  if (/loom/i.test(type)) return 3;
  return -1;
}

function equippableArmorOrOffhandSlot(item: SlotItemLike | null | undefined): number | null {
  const name = item?.name;
  if (!name) return null;
  if (name === 'shield') return 45;
  if (name.endsWith('_helmet') || name === 'turtle_helmet' || name === 'carved_pumpkin') return 5;
  if (name.endsWith('_chestplate') || name === 'elytra') return 6;
  if (name.endsWith('_leggings')) return 7;
  if (name.endsWith('_boots')) return 8;
  return null;
}

/**
 * Mirrors prismarine-windows `Window.prototype.shiftClick` transfer sections (with clean
 * main-inventory vs hotbar split and full external container bounds excluding output slots).
 */
function eligibleQuickMoveDestSlots(
  win: WindowLike | null | undefined,
  isPlayerInventory: boolean,
  sourceSlot: number,
  totalSlots: number
): Set<number> {
  const isPlayerInv = Boolean(isPlayerInventory || win?.type === 'minecraft:inventory');
  const inventoryStart = typeof win?.inventoryStart === 'number' && Number.isInteger(win.inventoryStart)
    ? win.inventoryStart
    : isPlayerInv
      ? STORAGE_SLOTS_START
      : Math.max(0, totalSlots - 36);
  const inventoryEnd = Math.min(
    totalSlots,
    typeof win?.inventoryEnd === 'number' && Number.isInteger(win.inventoryEnd)
      ? win.inventoryEnd
      : isPlayerInv
        ? STORAGE_SLOTS_END + 1
        : inventoryStart + 36
  );
  const rawHotbarStart = win?.hotbarStart;
  const hotbarStart = typeof rawHotbarStart === 'number' && Number.isInteger(rawHotbarStart)
    ? rawHotbarStart
    : Math.max(inventoryStart, inventoryEnd - 9);
  const craftingResultSlot = inferCraftingResultSlot(win, isPlayerInv);

  const dest = new Set<number>();
  const addRange = (start: number, end: number, excludeSlot = -1) => {
    const lo = Math.max(0, start);
    const hi = Math.min(totalSlots, end);
    for (let i = lo; i < hi; i++) {
      if (i !== sourceSlot && i !== excludeSlot) dest.add(i);
    }
  };

  if (isPlayerInv) {
    if (sourceSlot < inventoryStart || sourceSlot >= inventoryEnd) {
      addRange(inventoryStart, inventoryEnd);
    } else if (sourceSlot < hotbarStart) {
      addRange(hotbarStart, inventoryEnd);
    } else {
      addRange(inventoryStart, hotbarStart);
    }
  } else if (sourceSlot < inventoryStart) {
    addRange(inventoryStart, inventoryEnd);
  } else {
    addRange(0, inventoryStart, craftingResultSlot);
  }
  return dest;
}

/**
 * Cursor-safe, receipt-verified window operations (`click`, `quickMove`, `move`, `craft`, `close`).
 */
const VALID_WINDOW_ACTIONS = new Set(['click', 'quickMove', 'move', 'craft', 'close', 'inspect_slots', 'slot_options', 'place_recipe']);

export async function executeWindow(driver: WindowDriverLike, args: UnknownRecord = {}, ctx: OperationContextLike = {}) {
  const action = args.action;
  if (typeof action !== 'string' || !VALID_WINDOW_ACTIONS.has(action)) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Param "action" must be click, quickMove, move, craft, close, inspect_slots, slot_options, or place_recipe.', undefined));
  }
  if ((action === 'craft' || action === 'place_recipe') && (typeof args.item !== 'string' || !args.item.trim())) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, `Window ${action} action requires a non-empty item name.`, undefined));
  }
  return driver.operation(ctx, async (op: WindowOpLike) => {
    const { bot, epoch } = op;
    const s = driver.session;
    if (!s) throw error(E.NOT_CONNECTED, 'No connected bot.');
    const win = bot.currentWindow ?? bot.inventory;
    const isPlayerInv = !bot.currentWindow;
    const windowId = bot.currentWindow ? bot.currentWindow.id : 0;

    if (!assertWindowHandleMatches(driver, bot.currentWindow, args)) {
      return blocked('window_stale');
    }
    if (action !== 'close' && bot.currentWindow) {
      const revoked = checkOpenedContainerPolicy(driver);
      if (!revoked.allowed) {
        return blocked(revoked.reason ?? 'private_container', {
          closedWindow: Boolean(revoked.closedWindow),
          ...(revoked.message ? { message: revoked.message } : {}),
        });
      }
    }

    const totalSlots = win === bot.inventory ? STORAGE_SLOTS_END + 2 : (win?.slots?.length ?? STORAGE_SLOTS_START + 36);
    const inventoryStart = win?.inventoryStart ?? STORAGE_SLOTS_START;

    if (action === 'inspect_slots' || action === 'slot_options') {
      const snap = resolveWindowState(driver);
      const classified = classifyWindowSlots(bot.currentWindow, isPlayerInv, totalSlots, inventoryStart);
      const itemBySlot = new Map<number, SnapshotSlotEntry>();
      for (const it of snap.containerSlots) itemBySlot.set(it.slot, it);
      for (const it of snap.craftingSlots) itemBySlot.set(it.slot, it);
      for (const it of snap.armorSlots) itemBySlot.set(it.slot, it);
      for (const it of snap.playerSlots) itemBySlot.set(isPlayerInv ? it.slot : (it.windowSlot ?? it.slot), it);

      if (action === 'inspect_slots') {
        const zones: Record<string, number[]> = {};
        const slots = classified.map((meta) => {
          (zones[meta.zone] ??= []).push(meta.slot);
          const entry = itemBySlot.get(meta.slot) ?? null;
          return {
            ...meta,
            item: entry ? { name: entry.name, count: entry.count } : null,
            itemRef: entry?.itemRef ?? null,
          };
        });
        return {
          status: 'ok',
          action: 'inspect_slots',
          effects: FX.CONFIRMED,
          epoch,
          windowId: snap.id,
          windowGeneration: snap.windowGeneration,
          containerRev: snap.containerRev,
          isPlayerInventory: snap.isPlayerInventory,
          type: snap.type,
          slotCount: totalSlots,
          inventoryStart,
          zones,
          slots,
        };
      }

      // action === 'slot_options'
      const targetSlot = args.slot;
      if (typeof targetSlot !== 'number' || !Number.isSafeInteger(targetSlot) || targetSlot < 0 || targetSlot >= totalSlots) {
        throw wholeNotSent(error(E.BAD_ARGUMENT, `Window slot ${String(targetSlot)} out of bounds.`, undefined));
      }
      const meta = classified[targetSlot];
      const currentEntry = itemBySlot.get(targetSlot) ?? null;
      const argItemRef = asRecord(args.itemRef);
      if (argItemRef) {
        const refSlot = typeof argItemRef.slot === 'number' ? argItemRef.slot : undefined;
        const refEntry = refSlot != null ? (itemBySlot.get(refSlot) ?? null) : null;
        const check = verifyItemRef(argItemRef, refEntry, {
          epoch,
          containerRev: snap.containerRev,
          windowId,
          slot: refSlot,
          registryData: driver.data,
        });
        if (!check.ok) return blocked(check.reason ?? 'item_ref_mismatch');
      }
      const matchingPlayerSlots: Array<{
        slot: number;
        windowSlot: number | null | undefined;
        name: string | undefined;
        count: number | undefined;
        itemRef: ItemRefSnapshot | null;
      }> = [];
      if (meta.writable && !meta.takeOnly) {
        for (const ps of snap.playerSlots) {
          if (args.item && ps.name !== args.item) continue;
          if (argItemRef && ps.itemRef?.slot !== argItemRef.slot) continue;
          if (itemMatchesSlotAccepts(ps, meta.accepts)) {
            matchingPlayerSlots.push({
              slot: ps.slot,
              windowSlot: ps.windowSlot,
              name: ps.name,
              count: ps.count,
              itemRef: ps.itemRef,
            });
          }
        }
      }
      return {
        status: 'ok',
        action: 'slot_options',
        effects: FX.CONFIRMED,
        slot: targetSlot,
        zone: meta.zone,
        writable: meta.writable,
        takeOnly: meta.takeOnly,
        accepts: meta.accepts,
        currentItem: currentEntry ? { name: currentEntry.name, count: currentEntry.count } : null,
        currentItemRef: currentEntry?.itemRef ?? null,
        matchingPlayerSlots,
      };
    }

    if (action === 'craft') {
      const count = typeof args.count === 'number' ? args.count : 1;
      const useTable = args.useTable !== undefined ? Boolean(args.useTable) : true;
      if (bot.currentWindow && (!useTable || !/crafting/i.test(String(bot.currentWindow.type ?? '')))) {
        return blocked('window_busy');
      }
      const res = await driver.craft!(
        { item: (args.item as string).trim(), count, useTable },
        {
          ...ctx,
          ...(args.recipe && !Array.isArray(args.recipe) ? { recipe: args.recipe } : {}),
          signal: op.signal,
          guard: op.guard,
          mutationRecord: op.mutationRecord,
        }
      );
      return {
        status: res.partial ? 'partial' : 'ok',
        action: 'craft',
        ...res,
      };
    }

    if (action === 'close') {
      if (!bot.currentWindow) {
        return { status: 'ok', closed: false, alreadyClosed: true, effects: FX.CONFIRMED };
      }
      const closeSeq = driver.ledger.seq;
      const cursorBeforeClose = driver.ledger.current?.cursor ?? s.playerCursor ?? bot.currentWindow?.selectedItem ?? bot.inventory?.selectedItem ?? null;
      if (cursorBeforeClose != null && typeof bot.clickWindow === 'function') {
        const invStart = win === bot.inventory
          ? STORAGE_SLOTS_START
          : (typeof win?.inventoryStart === 'number' && Number.isInteger(win.inventoryStart) ? win.inventoryStart : Math.max(0, totalSlots - 36));
        const invEnd = Math.min(totalSlots, invStart + 36);
        const scopeForClose = driver.inventoryWindow(win, op) as WindowScopeLike;
        let emptySlot = -1;
        for (let i = invStart; i < invEnd; i++) {
          if (!(scopeForClose.slot(i) ?? win?.slots?.[i] ?? null)) { emptySlot = i; break; }
        }
        if (emptySlot >= 0) {
          try {
            const ret: unknown = bot.clickWindow(emptySlot, 0, 0);
            if (ret !== false) {
              await waitOp(op, ret);
              await driver.inventoryEvidence?.(
                scopeForClose,
                () => !scopeForClose.valid() || ((scopeForClose.cursor() ?? null) === null && (win?.selectedItem ?? null) === null),
                driver.inventoryWaitMs(op, 250)
              ).catch(() => {});
            }
          } catch {
            op.guard();
          }
        }
      }
      const hasActiveTransfer = Boolean(cursorBeforeClose != null || s.activeWindowClick || s.activeSyncWindow);
      const closed = driver.closeWindowSafely(s, bot, bot.currentWindow);
      if (!closed) return unknownCursor('window_close_unconfirmed');
      op.markDispatched?.();
      op.markFirstInput?.();
      op.mutationRecord?.markInput?.();
      const mutation = hasActiveTransfer ? op.mutationRecord?.beginMutation?.({ kind: 'window_close' }) : null;
      const cursorCleanNow = () => (s.playerCursor ?? null) === null && !bot.inventory?.selectedItem;
      const settled = () =>
        driver.epoch === epoch &&
        !bot.currentWindow &&
        !driver.ledger.inventoryStateStale &&
        driver.ledger.seq >= closeSeq;
      try {
        if (!hasActiveTransfer && settled() && cursorCleanNow()) {
          return { status: 'ok', closed: true, effects: FX.CONFIRMED };
        }
        if (!settled()) {
          await driver.syncPlayerInventory?.(op, settled, driver.inventoryWaitMs(op, 800));
        }
        if (s.playerCursor || bot.inventory?.selectedItem) {
          return unknownCursor('cursor_unknown');
        }
        if (mutation && settled()) op.mutationRecord?.confirmMutation?.(mutation);
        return {
          status: settled() ? 'ok' : 'unconfirmed',
          closed: true,
          effects: settled() ? FX.CONFIRMED : FX.UNKNOWN,
          ...(!settled() && { reason: 'window_close_unconfirmed' }),
        };
      } catch (err) {
        checkSignal(op.signal);
        if (driver.epoch !== epoch || driver.session !== s || s.ended) {
          throw error(E.EPOCH_STALE, 'Body generation changed.', undefined);
        }
        if (err instanceof ContractError && (err.code === E.INTERRUPTED || err.code === E.EPOCH_STALE)) {
          throw err;
        }
        return unknownCursor('window_close_unconfirmed');
      }
    }

    if (typeof bot.clickWindow !== 'function') {
      return blocked('window_unavailable');
    }
    const scope = driver.inventoryWindow(win, op) as WindowScopeLike;
    const ready = await driver.inventoryEvidence?.(scope, () => scope.initialized());
    if (!ready) return blocked('window_contents_unconfirmed');
    const recheckOpenPolicy = () => {
      if (!bot.currentWindow) return null;
      const rev = checkOpenedContainerPolicy(driver);
      return rev.allowed ? null : blocked(rev.reason ?? 'private_container', { closedWindow: Boolean(rev.closedWindow), ...(rev.message ? { message: rev.message } : {}) });
    };
    const postReadyDenied = recheckOpenPolicy();
    if (postReadyDenied) return postReadyDenied;

    if (action === 'place_recipe') {
      const targetItem = (args.item as string).trim();
      const repetitions = typeof args.count === 'number' ? args.count : 1;
      const isCraftingTable = !isPlayerInv && /crafting/i.test(String(bot.currentWindow?.type ?? ''));
      if (args.useTable === true && !isCraftingTable) {
        return blocked('requires_crafting_table');
      }
      if (!isPlayerInv && !isCraftingTable) {
        return blocked('window_busy');
      }
      const gridDim = isCraftingTable ? 3 : 2;
      const gridSize = gridDim * gridDim;
      const invStart = isPlayerInv ? STORAGE_SLOTS_START : (win?.inventoryStart ?? 10);
      const invEnd = Math.min(totalSlots, invStart + 36);

      // Ensure crafting grid is clean before placing
      for (let g = 1; g <= gridSize; g++) {
        if (scope.slot(g)) return blocked('crafting_grid_not_empty', { occupiedSlot: g });
      }
      if (driver.inventoryReady && !(await driver.inventoryReady(scope))) {
        return unknownCursor('cursor_unknown');
      }

      const countPlayerItems = (): Map<string, number> => {
        const totals = new Map<string, number>();
        for (let i = invStart; i < invEnd; i++) {
          const it = scope.slot(i);
          if (it?.name) totals.set(it.name, (totals.get(it.name) ?? 0) + (it.count ?? 0));
        }
        return totals;
      };
      const beforeTotals = countPlayerItems();
      const plan = resolveRecipeGrid(driver, targetItem, gridDim, args.recipe, beforeTotals);
      if (plan.error) return blocked(plan.error);

      const requiredPerCraft = new Map<string, number>();
      for (const name of plan.cells ?? []) {
        if (name) requiredPerCraft.set(name, (requiredPerCraft.get(name) ?? 0) + 1);
      }
      for (const [name, qty] of requiredPerCraft) {
        if ((beforeTotals.get(name) ?? 0) < qty * repetitions) {
          return blocked('missing_ingredients', { missing: name });
        }
      }

      let blockedByEnchanted = false;
      const findSourceSlot = (name: string): number => {
        for (let i = invStart; i < invEnd; i++) {
          const it = scope.slot(i);
          if (!it || it.name !== name || (it.count ?? 0) < 1) continue;
          if (args.allowEnchantedIngredients !== true && isHighValueEnchanted(it)) {
            blockedByEnchanted = true;
            continue;
          }
          return i;
        }
        return -1;
      };

      let totalCrafted = 0;
      let anyPlaced = false;
      const consumedExpected = new Map<string, number>();

      for (let rep = 0; rep < repetitions; rep++) {
        const repBeforeOut = countPlayerItems().get(targetItem) ?? 0;
        const repBeforeIngs = new Map<string, number>();
        for (const name of requiredPerCraft.keys()) {
          repBeforeIngs.set(name, countPlayerItems().get(name) ?? 0);
        }

        try {
          for (let idx = 0; idx < gridSize; idx++) {
            const needName = plan.cells?.[idx];
            if (!needName) continue;
            const gridSlot = idx + 1;
            const srcSlot = findSourceSlot(needName);
            if (srcSlot < 0) {
              return {
                status: anyPlaced ? 'partial' : 'blocked',
                action: 'place_recipe',
                effects: anyPlaced ? FX.PARTIAL : FX.CONFIRMED,
                dispatch: anyPlaced ? 'sent' : 'notSent',
                reason: blockedByEnchanted ? 'enchanted_ingredient_protected' : 'missing_ingredients',
                crafted: totalCrafted,
              };
            }
            const srcItem = scope.slot(srcSlot);
            await driver.moveInventoryStack?.(scope, srcSlot, gridSlot, 1, srcItem, scope.slot(gridSlot));
            anyPlaced = true;
          }
        } catch (err) {
          checkSignal(op.signal);
          if (driver.epoch !== epoch || driver.session !== s || s.ended) {
            throw error(E.EPOCH_STALE, 'Body generation changed.', undefined);
          }
          if (err instanceof ContractError && (err.code === E.INTERRUPTED || err.code === E.EPOCH_STALE)) throw err;
          return unknownCursor('recipe_placement_unconfirmed', { action: 'place_recipe', crafted: totalCrafted, dispatch: anyPlaced ? 'sent' : 'notSent' });
        }

        // Wait for server confirmation that output slot 0 holds the expected crafted item
        const outReady = await driver.inventoryEvidence?.(
          scope,
          () => scope.valid() && scope.initialized() && scope.slot(0)?.name === targetItem && (scope.slot(0)?.count ?? 0) >= 1,
          driver.inventoryWaitMs(op, 800)
        );
        if (!outReady) {
          return {
            status: 'blocked',
            action: 'place_recipe',
            effects: FX.PARTIAL,
            dispatch: 'sent',
            reason: 'recipe_output_not_confirmed',
            crafted: totalCrafted,
          };
        }
        const postCraftDenied = recheckOpenPolicy();
        if (postCraftDenied) return postCraftDenied;

        const outBefore = scope.slot(0);
        const expectedYield = Math.max(1, outBefore?.count ?? plan.expectedYield ?? 1);
        const takeAt = s.slotReceipt;
        const takeState: { pin?: WindowPinLike; dispatched?: unknown; failed: boolean; mutation: unknown } = {
          failed: false,
          mutation: null,
        };
        const dispatchTake = async (pinned?: UnknownRecord) => {
          takeState.pin = pinned as WindowPinLike | undefined;
          op.guard();
          op.markDispatched?.();
          try {
            const ret: unknown = op.bot.clickWindow?.(0, 0, 1);
            takeState.dispatched = ret;
            if (ret === false) return;
            op.markFirstInput?.();
            op.mutationRecord?.markInput?.();
            if (!takeState.pin?.blocked || takeState.pin?.sent) {
              takeState.mutation = op.mutationRecord?.beginMutation?.({ kind: 'craft_take', slot: 0 }) ?? null;
            }
            await waitOp(op, ret);
          } catch (err) {
            if (takeState.mutation && takeState.pin?.blocked && !takeState.pin?.sent) {
              op.mutationRecord?.rejectMutation?.(takeState.mutation, 'window_stale');
              takeState.mutation = null;
            }
            if (op.signal?.aborted) op.guard();
            if (!takeState.pin?.blocked && !(takeState.pin?.sent ?? true)) {
              if (takeState.mutation) op.mutationRecord?.rejectMutation?.(takeState.mutation, 'take_not_sent');
              throw err;
            }
            takeState.failed = true;
          }
        };
        if (typeof driver.withPinnedWindowClick === 'function') {
          await driver.withPinnedWindowClick(scope, dispatchTake);
        } else {
          await dispatchTake();
        }
        if (takeState.pin?.blocked || takeState.failed || takeState.dispatched === false) {
          if (takeState.pin?.blocked && !takeState.pin?.sent && takeState.mutation) {
            op.mutationRecord?.rejectMutation?.(takeState.mutation, 'take_blocked');
          }
          return unknownCursor('recipe_take_unconfirmed', { action: 'place_recipe', crafted: totalCrafted, dispatch: 'sent' });
        }
        scope.sent = true;

        // Bilateral verification: output gained AND ingredients consumed
        let bilateralOk = false;
        const verified = await driver.inventoryEvidence?.(scope, () => {
          if (!scope.valid() || !scope.initialized() || s.slotReceipt <= takeAt) return false;
          const afterMap = countPlayerItems();
          const gained = (afterMap.get(targetItem) ?? 0) - repBeforeOut;
          if (gained < expectedYield) return false;
          for (const [ing, reqQty] of requiredPerCraft) {
            const consumed = (repBeforeIngs.get(ing) ?? 0) - (afterMap.get(ing) ?? 0);
            if (consumed < reqQty) return false;
          }
          bilateralOk = true;
          return true;
        }, driver.inventoryWaitMs(op, 800));

        if (!verified || !bilateralOk) {
          return {
            status: 'unconfirmed',
            action: 'place_recipe',
            effects: FX.UNKNOWN,
            dispatch: 'sent',
            reason: 'recipe_bilateral_unconfirmed',
            crafted: totalCrafted,
          };
        }
        if (takeState.mutation) op.mutationRecord?.confirmMutation?.(takeState.mutation);
        totalCrafted += expectedYield;
        for (const [ing, reqQty] of requiredPerCraft) {
          consumedExpected.set(ing, (consumedExpected.get(ing) ?? 0) + reqQty);
        }
        // #84: Clear leftover byproduct containers (bucket/glass_bottle/bowl) from crafting grid between repetitions.
        if (rep + 1 < repetitions) {
          for (let g = 1; g <= gridSize; g++) {
            const remItem = scope.slot(g);
            if (!remItem) continue;
            const beforeRem = s.slotReceipt;
            try {
              const cleared: unknown = op.bot.clickWindow?.(g, 0, 1);
              if (cleared !== false) {
                await waitOp(op, cleared);
                await driver.inventoryEvidence?.(scope, () => !scope.valid() || (s.slotReceipt > beforeRem && !scope.slot(g)), driver.inventoryWaitMs(op, 400)).catch(() => {});
              }
            } catch {
              op.guard();
            }
          }
        }
      }

      return {
        status: 'ok',
        action: 'place_recipe',
        item: targetItem,
        crafted: totalCrafted,
        consumed: Object.fromEntries(consumedExpected),
        effects: FX.CONFIRMED,
        cursor: scope.cursor() ? structuredClone(scope.cursor()) : null,
      };
    }

    if (action === 'click' || action === 'quickMove') {
      const slot = args.slot;
      if (typeof slot !== 'number' || !Number.isSafeInteger(slot) || slot < 0 || slot >= totalSlots) {
        throw wholeNotSent(error(E.BAD_ARGUMENT, `Window slot ${String(slot)} out of bounds.`, undefined));
      }
      const mode = action === 'quickMove' ? 1 : (typeof args.mode === 'number' ? args.mode : 0);
      const button = action === 'quickMove' ? 0 : (args.button === 'right' ? 1 : 0);
      const eligibleDestSlots = action === 'quickMove'
        ? eligibleQuickMoveDestSlots(win, win === bot.inventory, slot, totalSlots) : new Set<number>();
      const beforeCursor = scope.cursor();
      const beforeSlot = scope.slot(slot);
      const predSlot = win?.slots?.[slot] ?? null;
      const predCursor = win?.selectedItem ?? null;
      if (!sameCursorOrNull(beforeSlot, predSlot) || !sameCursorOrNull(beforeCursor, predCursor)) {
        return blocked('inventory_changed');
      }
      if (args.itemRef) {
        const refCheck = verifyItemRef(args.itemRef, beforeSlot, {
          epoch,
          containerRev: driver.ledger.seq,
          windowId,
          slot,
          registryData: driver.data,
        });
        if (!refCheck.ok) return blocked(refCheck.reason ?? 'item_ref_mismatch');
      }
      if (action === 'quickMove' && !beforeSlot) {
        return blocked('empty_slot');
      }
      const resSlot = inferCraftingResultSlot(win, win === bot.inventory);
      if (action === 'click' && resSlot >= 0 && slot === resSlot && beforeCursor && (!beforeSlot || !sameItemType(beforeCursor, beforeSlot))) {
        return blocked('readonly_output_slot');
      }
      if (isShulkerWindow(win)) {
        if (action === 'click' && slot < inventoryStart && beforeCursor && isShulkerBoxItem(beforeCursor)) {
          return blocked('shulker_nesting_forbidden');
        }
        if (action === 'quickMove' && slot >= inventoryStart && isShulkerBoxItem(beforeSlot)) {
          return blocked('shulker_nesting_forbidden');
        }
      }

      if (action === 'quickMove' && win === bot.inventory && slot >= STORAGE_SLOTS_START && slot <= STORAGE_SLOTS_END) {
        const equipSlot = equippableArmorOrOffhandSlot(beforeSlot);
        if (equipSlot != null && !scope.slot(equipSlot)) eligibleDestSlots.add(equipSlot);
      }
      const beforeSlots = captureScopedSlots(scope, [slot, ...eligibleDestSlots]);
      const at = s.slotReceipt;
      const clickState: { pin?: WindowPinLike; dispatched?: unknown; mutation?: unknown; failed: boolean } = { failed: false };
      const dispatchClick = async (pinned?: UnknownRecord) => {
        clickState.pin = pinned as WindowPinLike | undefined;
        op.guard();
        const wasDispatched = Boolean(op._dispatched);
        op.markDispatched?.();
        let accepted = false;
        try {
          const ret: unknown = op.bot.clickWindow?.(slot, button, mode);
          clickState.dispatched = ret;
          if (ret === false) {
            if (!wasDispatched) op._dispatched = false;
            return;
          }
          accepted = true;
          op.markFirstInput?.();
          op.mutationRecord?.markInput?.();
          clickState.mutation = op.mutationRecord?.beginMutation?.({ kind: 'window_click', slot });
          await waitOp(op, ret);
        } catch (err) {
          // Cancellation keeps its typed error; the operation annotates the sent effect.
          if (op.signal?.aborted) op.guard();
          if (!clickState.pin?.blocked && !(clickState.pin?.sent ?? accepted)) {
            op.guard();
            throw err;
          }
          clickState.failed = true;
        }
      };
      if (typeof driver.withPinnedWindowClick === 'function') {
        await driver.withPinnedWindowClick(scope, dispatchClick);
      } else {
        await dispatchClick();
      }
      if (clickState.pin?.blocked) {
        if (clickState.mutation && !clickState.pin.sent) op.mutationRecord?.rejectMutation?.(clickState.mutation, 'window_stale');
        return clickState.pin.sent ? unknownCursor('window_stale', { dispatch: 'sent' }) : blocked('window_stale');
      }
      if (clickState.failed) return unknownCursor('cursor_unknown', { dispatch: 'sent' });
      if (clickState.dispatched === false) return blocked('window_click_declined');
      scope.sent = true;
      op.guard();

      const isCraftingResultSlot = resSlot >= 0 && slot === resSlot;
      const receipt = (): SlotDiffEntry[] | null => {
        const afterSlot = scope.slot(slot), cursor = scope.cursor();
        if (!sameCursorOrNull(cursor, win?.selectedItem ?? null)) return null;
        if (action === 'click') {
          if (isCraftingResultSlot) {
            if (!tookCraftingOutput(beforeSlot, beforeCursor, afterSlot, cursor)) return null;
          } else if ((sameCursorOrNull(beforeSlot, afterSlot) && sameCursorOrNull(cursor, beforeCursor)) ||
                     !stacksBalance(beforeSlot, beforeCursor, afterSlot, cursor)) return null;
          return diffSlotSnapshots(beforeSlots, captureScopedSlots(scope, [slot]));
        }
        if (!beforeSlot) return null;
        if (!sameCursorOrNull(cursor, beforeCursor) || (afterSlot && !sameItemType(afterSlot, beforeSlot))) return null;
        const moved = (beforeSlot.count ?? 0) - (afterSlot?.count ?? 0);
        if (moved <= 0) return null;
        const gains: number[] = [];
        let gained = 0;
        for (const i of eligibleDestSlots) {
          const before = beforeSlots.get(i), after = scope.slot(i);
          if (after && sameItemType(after, beforeSlot) && (!before || sameItemType(before, beforeSlot)) &&
              (after.count ?? 0) > (before?.count ?? 0)) {
            gains.push(i);
            gained += (after.count ?? 0) - (before?.count ?? 0);
          }
        }
        if (isCraftingResultSlot ? gained < moved : gained !== moved) return null;
        const matched = [slot, ...gains];
        const beforeMatched = new Map<number, SlotItemLike>();
        for (const i of matched) {
          const b = beforeSlots.get(i);
          if (b) beforeMatched.set(i, b);
        }
        return diffSlotSnapshots(beforeMatched, captureScopedSlots(scope, matched));
      };
      let changedSlots: SlotDiffEntry[] | null = null;
      const gotReceipt = await driver.inventoryEvidence?.(scope, () =>
        scope.valid() && scope.initialized() && s.slotReceipt > at && (changedSlots = receipt()) !== null);
      if (!gotReceipt || !scope.valid()) return unknownCursor('cursor_unknown', { dispatch: 'sent' });
      if (clickState.mutation) op.mutationRecord?.confirmMutation?.(clickState.mutation);
      const afterCursor = scope.cursor();
      const containerEvidence = buildContainerReceiptEvidence(driver, win, bot, windowId, changedSlots);
      return {
        status: 'ok',
        effects: FX.CONFIRMED,
        action,
        slot,
        changedSlots,
        cursor: afterCursor ? structuredClone(afterCursor) : null,
        ...(containerEvidence ?? {}),
      };
    }

    // action === 'move'
    const { from, to } = args;
    if (typeof from !== 'number' || typeof to !== 'number' || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from === to || from < 0 || to < 0 || from >= totalSlots || to >= totalSlots) {
      throw wholeNotSent(error(E.BAD_ARGUMENT, 'Window move requires distinct valid from and to slot indices.', undefined));
    }
    if (driver.inventoryReady && !(await driver.inventoryReady(scope))) {
      return unknownCursor('cursor_unknown');
    }
    const source = scope.slot(from);
    const target = scope.slot(to);
    if (!source) return blocked('missing_item');
    const resSlot = inferCraftingResultSlot(win, win === bot.inventory);
    if (resSlot >= 0 && to === resSlot) {
      return blocked('readonly_output_slot');
    }
    if (isShulkerWindow(win) && to < inventoryStart && isShulkerBoxItem(source)) {
      return blocked('shulker_nesting_forbidden');
    }
    if (args.itemRef) {
      const refCheck = verifyItemRef(args.itemRef, source, {
        epoch,
        containerRev: driver.ledger.seq,
        windowId,
        slot: from,
        registryData: driver.data,
      });
      if (!refCheck.ok) return blocked(refCheck.reason ?? 'item_ref_mismatch');
    }
    const sourceCount = source.count ?? 0;
    const moveCount = args.count !== undefined ? args.count : sourceCount;
    if (typeof moveCount !== 'number' || !Number.isSafeInteger(moveCount) || moveCount < 1 || moveCount > sourceCount) {
      throw wholeNotSent(error(E.BAD_ARGUMENT, `Invalid move count ${String(moveCount)}.`, undefined));
    }
    const maxStack = runResolveMaxStackSize(target ?? source, driver.data);
    if ((target && (itemVariantKey(target) !== itemVariantKey(source) || (target.count ?? 0) + moveCount > maxStack)) || moveCount > maxStack) {
      return blocked('target_slot_full');
    }

    const transferred = [from, to];
    const beforeSlots = captureScopedSlots(scope, transferred);
    const changes = () => diffSlotSnapshots(beforeSlots, captureScopedSlots(scope, transferred));

    try {
      await driver.moveInventoryStack?.(scope, from, to, moveCount, source, target);
      if (!scope.valid()) return unknownCursor('window_stale', { dispatch: 'sent' });
      const changedSlots = changes();
      const containerEvidence = buildContainerReceiptEvidence(driver, win, bot, windowId, changedSlots);
      return {
        status: 'ok',
        effects: FX.CONFIRMED,
        action: 'move',
        from,
        to,
        count: moveCount,
        changedSlots,
        cursor: null,
        ...(containerEvidence ?? {}),
      };
    } catch (err: unknown) {
      checkSignal(op.signal);
      if (driver.epoch !== epoch || driver.session !== s || s.ended) {
        throw error(E.EPOCH_STALE, 'Body generation changed.', undefined);
      }
      if (err instanceof ContractError && (err.code === E.INTERRUPTED || err.code === E.EPOCH_STALE)) {
        throw err;
      }
      const errRec = asRecord(err);
      const details = asRecord(errRec?.details);
      if (details?.reason === 'result_slot_atomic_take_only') return blocked('result_slot_atomic_take_only');
      if (details?.policyRevoked === true) return blocked(typeof details.reason === 'string' ? details.reason : 'private_container');
      if (details?.cursorRecovered) {
        if (!scope.valid() || (scope.cursor() ?? null) !== null || (win?.selectedItem ?? null) !== null) {
          return unknownCursor('cursor_unknown');
        }
        const changedSlots = changes();
        const cleanRollback = changedSlots.length === 0;
        return {
          status: cleanRollback ? 'blocked' : 'partial',
          dispatch: 'sent',
          effects: cleanRollback ? FX.CONFIRMED : FX.PARTIAL,
          ...(cleanRollback ? { confirmed: false } : {}),
          reason: typeof details.reason === 'string' ? details.reason : 'window_move_failed',
          cursor: null,
          changedSlots,
        };
      }
      if (details?.cursorKnownEmpty) {
        return {
          status: 'unconfirmed',
          effects: FX.UNKNOWN,
          reason: typeof details.reason === 'string' ? details.reason : 'window_move_unconfirmed',
          cursor: null,
          cursorUnknown: false,
        };
      }
      return scope.sent ? unknownCursor('cursor_unknown') : blocked('window_move_not_sent');
    }
  }, 'mc.window');
}
