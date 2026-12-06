import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX, isFuelItem } from '../../contracts/index.js';
import { diffSlotSnapshots, playerWindowSlot } from '../inventory/player-slots.js';
import { itemVariantKey, resolveMaxStackSize, STORAGE_SLOTS_END, STORAGE_SLOTS_START } from '../inventory/capacity.js';
import { isHighValueEnchanted, makeItemRef, verifyItemRef } from '../inventory/item-ref.js';
import { check as checkSignal, error, wholeNotSent } from '../world/driver-helpers.js';

const MAX_WINDOW_TITLE_LEN = 128;

export function sanitizeWindowTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, '').trim();
  return cleaned.length > MAX_WINDOW_TITLE_LEN ? cleaned.slice(0, MAX_WINDOW_TITLE_LEN) : cleaned;
}

function blocked(reason: any, extra: Record<string, any> = {}) {
  return { status: 'blocked', dispatch: 'notSent', effects: FX.CONFIRMED, reason, ...extra };
}

function unknownCursor(reason = 'cursor_unknown', extra: Record<string, any> = {}) {
  return { status: 'unconfirmed', effects: FX.UNKNOWN, reason, cursorUnknown: true, ...extra };
}

function isShulkerWindow(win: any) {
  return /shulker/i.test(String(win?.type ?? ''));
}

function isShulkerBoxItem(item: any) {
  const name = item?.name;
  return typeof name === 'string' && (name === 'shulker_box' || name.endsWith('_shulker_box'));
}

function classifyWindowSlots(win: any, isPlayerInventory: any, totalSlots: any, inventoryStart: any) {
  const type = win?.type ? String(win.type).replace(/^minecraft:/, '').toLowerCase() : 'player';
  const resultSlot = inferCraftingResultSlot(win, isPlayerInventory);
  const slots = [];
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

function itemMatchesSlotAccepts(item: any, accepts: any) {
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

function resolveRecipeGrid(driver: any, targetItem: any, gridDim: any, explicitRecipe: any, availableCounts: any) {
  const maxCells = gridDim * gridDim;
  if (Array.isArray(explicitRecipe)) {
    if (explicitRecipe.length === 9 && gridDim < 3) return { error: 'requires_crafting_table' };
    const cells = new Array(maxCells).fill(null);
    if (explicitRecipe.length === 4 && gridDim === 3) {
      cells[0] = explicitRecipe[0] ?? null;
      cells[1] = explicitRecipe[1] ?? null;
      cells[3] = explicitRecipe[2] ?? null;
      cells[4] = explicitRecipe[3] ?? null;
    } else {
      for (let i = 0; i < Math.min(maxCells, explicitRecipe.length); i++) cells[i] = explicitRecipe[i] ?? null;
    }
    return { cells, expectedYield: 1 };
  }
  const data = driver.data;
  const itemMeta = data?.itemsByName?.[targetItem];
  if (!itemMeta) return { error: 'unknown_recipe' };
  const recipes = data?.recipes?.[itemMeta.id];
  if (!Array.isArray(recipes) || !recipes.length) return { error: 'no_recipe' };

  const resolveItemName = (raw: any) => {
    if (raw === null || raw === undefined) return null;
    const id = typeof raw === 'object' ? raw.id : raw;
    return data.items?.[id]?.name ?? null;
  };

  let needsTableOnly = false;
  let bestCandidate: any = null;
  for (const r of recipes) {
    const cells = new Array(maxCells).fill(null);
    if (Array.isArray(r.inShape)) {
      const h = r.inShape.length;
      const w = Math.max(0, ...r.inShape.map((row: any) => (Array.isArray(row) ? row.length : 0)));
      if (h > gridDim || w > gridDim) { needsTableOnly = true; continue; }
      let invalid = false;
      for (let row = 0; row < h; row++) {
        for (let col = 0; col < (r.inShape[row]?.length ?? 0); col++) {
          const cellVal = r.inShape[row][col];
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
    const needed = new Map();
    for (const c of cells) {
      if (c) needed.set(c, (needed.get(c) ?? 0) + 1);
    }
    if (needed.size === 0) continue;
    let maxReps = Infinity;
    for (const [name, qty] of needed) {
      const avail = availableCounts.get(name) ?? 0;
      maxReps = Math.min(maxReps, Math.floor(avail / qty));
    }
    if (maxReps >= 1 && (!bestCandidate || maxReps > bestCandidate.maxReps)) {
      bestCandidate = { cells, expectedYield: r.result?.count ?? 1, needed, maxReps };
    }
  }
  if (bestCandidate) {
    return { cells: bestCandidate.cells, expectedYield: bestCandidate.expectedYield, needed: bestCandidate.needed };
  }
  return { error: needsTableOnly ? 'requires_crafting_table' : 'missing_ingredients' };
}

function resolveWindowState(driver: any) {
  const bot = driver.session?.bot;
  const win = bot?.currentWindow ?? null;
  const current = driver.ledger.current;
  const isPlayerInventory = !win;
  const id = win ? win.id : 0;
  const type = win?.type ? String(win.type).replace(/^minecraft:/, '') : 'player';
  const epoch = driver.epoch ?? 0;
  const containerRev = driver.ledger.seq ?? 0;
  const properties = current?.properties ? Object.fromEntries(current.properties) : {};
  const containerSlots = current?.containerSlots
    ? current.containerSlots
        .map((s: any, slot: any) => (s ? {
          slot,
          ...structuredClone(s),
          stackSize: s.stackSize ?? resolveMaxStackSize(s.name, driver.data),
          itemRef: makeItemRef(s, { epoch, containerRev, windowId: id, slot, registryData: driver.data }),
        } : null))
        .filter(Boolean)
    : [];
  const inventoryStart = win?.inventoryStart ?? STORAGE_SLOTS_START;
  const playerSlots = [...driver.ledger.slots.entries()].map(([slot, entry]) => {
    const windowSlot = playerWindowSlot(slot, inventoryStart, !isPlayerInventory);
    return {
      ...structuredClone(entry),
      stackSize: entry.stackSize ?? resolveMaxStackSize(entry.name, driver.data),
      slot,
      windowSlot,
      itemRef: makeItemRef(entry, {
        epoch,
        containerRev,
        windowId: isPlayerInventory ? 0 : id,
        slot: isPlayerInventory ? slot : windowSlot,
        registryData: driver.data,
      }),
    };
  });
  const craftingSlots = isPlayerInventory
    ? [...driver.ledger.craftingSlots.entries()].map(([slot, entry]) => ({
        slot,
        ...structuredClone(entry),
        stackSize: entry.stackSize ?? resolveMaxStackSize(entry.name, driver.data),
        itemRef: makeItemRef(entry, { epoch, containerRev, windowId: 0, slot, registryData: driver.data }),
      }))
    : [];
  const armorSlots = [...driver.ledger.armorSlots.entries()].map(([slot, entry]) => ({
    slot,
    ...structuredClone(entry),
    stackSize: entry.stackSize ?? resolveMaxStackSize(entry.name, driver.data),
    itemRef: makeItemRef(entry, { epoch, containerRev, windowId: 0, slot, registryData: driver.data }),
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

function buildContainerReceiptEvidence(driver: any, win: any, bot: any, windowId: number, changedSlots: any[] | null | undefined) {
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
export function inspectWindow(driver: any) {
  const state = resolveWindowState(driver);
  if (!state.isPlayerInventory && typeof driver._recordOpenedContainerSnapshot === 'function') {
    driver._recordOpenedContainerSnapshot(driver.session);
  }
  return state;
}

function captureScopedSlots(scope: any, slots: any) {
  const map = new Map();
  for (const i of slots) {
    const item = scope.slot(i);
    if (item) map.set(i, item);
  }
  return map;
}

function stacksBalance(beforeSlot: any,beforeCursor: any,afterSlot: any,afterCursor: any) {
  const before=[beforeSlot,beforeCursor], after=[afterSlot,afterCursor];
  const count=(list: any,item: any)=>list.reduce((sum: any,s: any)=>sum+(sameItemType(s,item)?s.count:0),0);
  return [...before,...after].every(item=>!item || count(before,item)===count(after,item));
}

function sameItemType(a: any, b: any) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.name && b.name) return itemVariantKey(a) === itemVariantKey(b);
  return (a.name ?? null) === (b.name ?? null) && (a.itemId ?? null) === (b.itemId ?? null) && (a.damage ?? null) === (b.damage ?? null);
}

function sameCursorOrNull(a: any, b: any) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.count === b.count && sameItemType(a, b);
}

function tookCraftingOutput(beforeSlot: any, beforeCursor: any, afterSlot: any, cursor: any) {
  return beforeSlot && sameItemType(cursor, beforeSlot) &&
    (!beforeCursor || sameItemType(beforeCursor, beforeSlot)) &&
    cursor.count === (beforeCursor?.count ?? 0) + beforeSlot.count &&
    (!afterSlot || sameCursorOrNull(afterSlot, beforeSlot));
}

function assertWindowHandleMatches(driver: any, win: any, args: any) {
  if (args.windowId !== undefined) {
    const actualId = win ? win.id : 0;
    if (args.windowId !== actualId) return false;
  }
  if (args.generation !== undefined && args.generation !== driver.ledger.windowGeneration) {
    return false;
  }
  return true;
}

export function inferCraftingResultSlot(win: any, isPlayerInv: any) {
  if (Number.isInteger(win?.craftingResultSlot)) return win.craftingResultSlot;
  if (isPlayerInv) return 0;
  const type = String(win?.type ?? '');
  if (/crafting/i.test(type)) return 0;
  if (/stonecutter/i.test(type)) return 1;
  if (/smithing/i.test(type)) return Number.isInteger(win?.inventoryStart) && win.inventoryStart >= 4 ? 3 : 2;
  if (/(furnace|blast_furnace|smoker|anvil|grindstone|merchant|villager|cartography)/i.test(type)) return 2;
  if (/loom/i.test(type)) return 3;
  return -1;
}

function equippableArmorOrOffhandSlot(item: any) {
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
function eligibleQuickMoveDestSlots(win: any, isPlayerInventory: any, sourceSlot: any, totalSlots: any) {
  const isPlayerInv = Boolean(isPlayerInventory || win?.type === 'minecraft:inventory');
  const inventoryStart = Number.isInteger(win?.inventoryStart)
    ? win.inventoryStart
    : isPlayerInv
      ? STORAGE_SLOTS_START
      : Math.max(0, totalSlots - 36);
  const inventoryEnd = Math.min(
    totalSlots,
    Number.isInteger(win?.inventoryEnd)
      ? win.inventoryEnd
      : isPlayerInv
        ? STORAGE_SLOTS_END + 1
        : inventoryStart + 36
  );
  const hotbarStart = Number.isInteger(win?.hotbarStart)
    ? win.hotbarStart
    : Math.max(inventoryStart, inventoryEnd - 9);
  const craftingResultSlot = inferCraftingResultSlot(win, isPlayerInv);

  const dest = new Set<number>();
  const addRange = (start: any, end: any, excludeSlot = -1) => {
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
export async function executeWindow(driver: any, args: Record<string, any> = {}, ctx: Record<string, any> = {}) {
  const action = args.action;
  if (!['click', 'quickMove', 'move', 'craft', 'close', 'inspect_slots', 'slot_options', 'place_recipe'].includes(action)) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Param "action" must be click, quickMove, move, craft, close, inspect_slots, slot_options, or place_recipe.', undefined));
  }

  if ((action === 'craft' || action === 'place_recipe') && (typeof args.item !== 'string' || !args.item.trim())) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, `Window ${action} action requires a non-empty item name.`, undefined));
  }

  return driver.operation(ctx, async (op: any) => {
    const { bot, epoch } = op;
    const s = driver.session;
    const win = bot.currentWindow ?? bot.inventory;
    const isPlayerInv = !bot.currentWindow;
    const windowId = bot.currentWindow ? bot.currentWindow.id : 0;

    if (!assertWindowHandleMatches(driver, bot.currentWindow, args)) {
      return blocked('window_stale');
    }

    const totalSlots = win === bot.inventory ? STORAGE_SLOTS_END + 2 : (win.slots?.length ?? STORAGE_SLOTS_START + 36);
    const inventoryStart = win?.inventoryStart ?? STORAGE_SLOTS_START;

    if (action === 'inspect_slots' || action === 'slot_options') {
      const snap = resolveWindowState(driver);
      const classified = classifyWindowSlots(bot.currentWindow, isPlayerInv, totalSlots, inventoryStart);
      const itemBySlot = new Map();
      for (const it of snap.containerSlots) itemBySlot.set(it.slot, it);
      for (const it of snap.craftingSlots) itemBySlot.set(it.slot, it);
      for (const it of snap.armorSlots) itemBySlot.set(it.slot, it);
      for (const it of snap.playerSlots) itemBySlot.set(isPlayerInv ? it.slot : it.windowSlot, it);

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
      if (!Number.isSafeInteger(targetSlot) || targetSlot < 0 || targetSlot >= totalSlots) {
        throw wholeNotSent(error(E.BAD_ARGUMENT, `Window slot ${targetSlot} out of bounds.`, undefined));
      }
      const meta = classified[targetSlot];
      const currentEntry = itemBySlot.get(targetSlot) ?? null;
      if (args.itemRef) {
        const refEntry = itemBySlot.get(args.itemRef.slot) ?? null;
        const check = verifyItemRef(args.itemRef, refEntry, {
          epoch,
          containerRev: snap.containerRev,
          windowId,
          slot: args.itemRef.slot,
          registryData: driver.data,
        } as any);
        if (!check.ok) return blocked(check.reason);
      }
      const matchingPlayerSlots = [];
      if (meta.writable && !meta.takeOnly) {
        for (const ps of snap.playerSlots) {
          if (args.item && ps.name !== args.item) continue;
          if (args.itemRef && ps.itemRef?.slot !== args.itemRef.slot) continue;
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
      const count = args.count ?? 1;
      const useTable = args.useTable ?? true;
      if (bot.currentWindow && (!useTable || !/crafting/i.test(String(bot.currentWindow.type ?? '')))) {
        return blocked('window_busy');
      }
      const res = await driver.craft(
        { item: args.item.trim(), count, useTable },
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
          : (Number.isInteger(win?.inventoryStart) ? win.inventoryStart : Math.max(0, totalSlots - 36));
        const invEnd = Math.min(totalSlots, invStart + 36);
        const scopeForClose = driver.inventoryWindow(win, op);
        let emptySlot = -1;
        for (let i = invStart; i < invEnd; i++) {
          if (!(scopeForClose.slot(i) ?? win.slots?.[i] ?? null)) { emptySlot = i; break; }
        }
        if (emptySlot >= 0) {
          try {
            const ret = bot.clickWindow(emptySlot, 0, 0);
            if (ret !== false) {
              await op.wait(ret);
              await driver.inventoryEvidence(
                scopeForClose,
                () => !scopeForClose.valid() || ((scopeForClose.cursor() ?? null) === null && (win.selectedItem ?? null) === null),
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
      const mutation = hasActiveTransfer ? op.mutationRecord?.beginMutation?.({kind:'window_close'}) : null;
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
    const scope = driver.inventoryWindow(win, op);
    const ready = await driver.inventoryEvidence(scope, () => scope.initialized());
    if (!ready) {
      return blocked('window_contents_unconfirmed');
    }

    if (action === 'place_recipe') {
      const targetItem = args.item.trim();
      const repetitions = args.count ?? 1;
      const isCraftingTable = !isPlayerInv && /crafting/i.test(String(bot.currentWindow?.type ?? ''));
      if (args.useTable === true && !isCraftingTable) {
        return blocked('requires_crafting_table');
      }
      if (!isPlayerInv && !isCraftingTable) {
        return blocked('window_busy');
      }
      const gridDim = isCraftingTable ? 3 : 2;
      const gridSize = gridDim * gridDim;
      const invStart = isPlayerInv ? STORAGE_SLOTS_START : (win.inventoryStart ?? 10);
      const invEnd = Math.min(totalSlots, invStart + 36);

      // Ensure crafting grid is clean before placing
      for (let g = 1; g <= gridSize; g++) {
        if (scope.slot(g)) return blocked('crafting_grid_not_empty', { occupiedSlot: g });
      }
      if (!(await driver.inventoryReady(scope))) {
        return unknownCursor('cursor_unknown');
      }

      const countPlayerItems = () => {
        const totals = new Map();
        for (let i = invStart; i < invEnd; i++) {
          const it = scope.slot(i);
          if (it?.name) totals.set(it.name, (totals.get(it.name) ?? 0) + (it.count ?? 0));
        }
        return totals;
      };
      const beforeTotals = countPlayerItems();
      const plan = resolveRecipeGrid(driver, targetItem, gridDim, args.recipe, beforeTotals);
      if (plan.error) return blocked(plan.error);

      const requiredPerCraft = new Map();
      for (const name of plan.cells!) {
        if (name) requiredPerCraft.set(name, (requiredPerCraft.get(name) ?? 0) + 1);
      }
      for (const [name, qty] of requiredPerCraft) {
        if ((beforeTotals.get(name) ?? 0) < qty * repetitions) {
          return blocked('missing_ingredients', { missing: name });
        }
      }

      let blockedByEnchanted = false;
      const findSourceSlot = (name: any) => {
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
      const consumedExpected = new Map();

      for (let rep = 0; rep < repetitions; rep++) {
        const repBeforeOut = countPlayerItems().get(targetItem) ?? 0;
        const repBeforeIngs = new Map();
        for (const name of requiredPerCraft.keys()) {
          repBeforeIngs.set(name, countPlayerItems().get(name) ?? 0);
        }

        try {
          for (let idx = 0; idx < gridSize; idx++) {
            const needName = plan.cells![idx];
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
            await driver.moveInventoryStack(scope, srcSlot, gridSlot, 1, srcItem, scope.slot(gridSlot));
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
        const outReady = await driver.inventoryEvidence(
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

        const outBefore = scope.slot(0);
        const expectedYield = Math.max(1, outBefore?.count ?? plan.expectedYield ?? 1);
        const takeAt = s.slotReceipt;
        let pin: any, dispatched: any, takeFailed = false;
        let takeMutation: any = null;
        const dispatchTake = async (pinned?: any) => {
          pin = pinned;
          op.guard();
          op.markDispatched?.();
          try {
            dispatched = op.bot.clickWindow(0, 0, 1);
            if (dispatched === false) return;
            op.markFirstInput?.();
            op.mutationRecord?.markInput?.();
            if (!pin?.blocked || pin?.sent) {
              takeMutation = op.mutationRecord?.beginMutation?.({ kind: 'craft_take', slot: 0 }) ?? null;
            }
            await op.wait(dispatched);
          } catch (err) {
            if (takeMutation && pin?.blocked && !pin?.sent) {
              op.mutationRecord?.rejectMutation?.(takeMutation, 'window_stale');
              takeMutation = null;
            }
            if (op.signal?.aborted) op.guard();
            if (!pin?.blocked && !(pin?.sent ?? true)) {
              if (takeMutation) op.mutationRecord?.rejectMutation?.(takeMutation, 'take_not_sent');
              throw err;
            }
            takeFailed = true;
          }
        };
        if (typeof driver.withPinnedWindowClick === 'function') {
          await driver.withPinnedWindowClick(scope, dispatchTake);
        } else {
          await dispatchTake();
        }
        if (pin?.blocked || takeFailed || dispatched === false) {
          if (pin?.blocked && !pin?.sent && takeMutation) {
            op.mutationRecord?.rejectMutation?.(takeMutation, 'take_blocked');
          }
          return unknownCursor('recipe_take_unconfirmed', { action: 'place_recipe', crafted: totalCrafted, dispatch: 'sent' });
        }
        scope.sent = true;

        // Bilateral verification: output gained AND ingredients consumed
        let bilateralOk = false;
        const verified = await driver.inventoryEvidence(scope, () => {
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
        if (takeMutation) op.mutationRecord?.confirmMutation?.(takeMutation);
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
              const cleared = op.bot.clickWindow(g, 0, 1);
              if (cleared !== false) {
                await op.wait(cleared);
                await driver.inventoryEvidence(scope, () => !scope.valid() || (s.slotReceipt > beforeRem && !scope.slot(g)), driver.inventoryWaitMs(op, 400)).catch(() => {});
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
      if (!Number.isSafeInteger(slot) || slot < 0 || slot >= totalSlots) {
        throw wholeNotSent(error(E.BAD_ARGUMENT, `Window slot ${slot} out of bounds.`, undefined));
      }
      const mode = action === 'quickMove' ? 1 : (args.mode ?? 0);
      const button = action === 'quickMove' ? 0 : (args.button === 'right' ? 1 : 0);
      const eligibleDestSlots = action==='quickMove'
        ? eligibleQuickMoveDestSlots(win,win===bot.inventory,slot,totalSlots) : new Set<number>();
      const beforeCursor = scope.cursor();
      const beforeSlot = scope.slot(slot);
      const predSlot = win.slots?.[slot] ?? null;
      const predCursor = win.selectedItem ?? null;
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
        } as any);
        if (!refCheck.ok) return blocked(refCheck.reason);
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

      if (action==='quickMove' && win===bot.inventory && slot>=STORAGE_SLOTS_START && slot<=STORAGE_SLOTS_END) {
        const equipSlot=equippableArmorOrOffhandSlot(beforeSlot);
        if (equipSlot!=null && !scope.slot(equipSlot)) eligibleDestSlots.add(equipSlot);
      }
      const beforeSlots=captureScopedSlots(scope,[slot,...eligibleDestSlots]);
      const at = s.slotReceipt;
      let pin: any, dispatched: any, mutation: any, clickFailed = false;
      const dispatchClick = async (pinned?: any) => {
        pin = pinned;
        op.guard();
        const wasDispatched = Boolean(op._dispatched);
        op.markDispatched?.();
        let accepted = false;
        try {
          dispatched = op.bot.clickWindow(slot, button, mode);
          if (dispatched === false) {
            if (!wasDispatched) op._dispatched = false;
            return;
          }
          accepted = true;
          op.markFirstInput?.();
          op.mutationRecord?.markInput?.();
          mutation=op.mutationRecord?.beginMutation?.({kind:'window_click',slot});
          await op.wait(dispatched);
        } catch (err) {
          // Cancellation keeps its typed error; the operation annotates the sent effect.
          if (op.signal?.aborted) op.guard();
          if (!pin?.blocked && !(pin?.sent ?? accepted)) {
            op.guard();
            throw err;
          }
          clickFailed = true;
        }
      };
      if (typeof driver.withPinnedWindowClick === 'function') {
        await driver.withPinnedWindowClick(scope, dispatchClick);
      } else {
        await dispatchClick();
      }
      if (pin?.blocked) {
        if (mutation && !pin.sent) op.mutationRecord?.rejectMutation?.(mutation,'window_stale');
        return pin.sent ? unknownCursor('window_stale',{dispatch:'sent'}) : blocked('window_stale');
      }
      if (clickFailed) return unknownCursor('cursor_unknown',{dispatch:'sent'});
      if (dispatched === false) return blocked('window_click_declined');
      scope.sent = true;
      op.guard();

      const isCraftingResultSlot = resSlot >= 0 && slot === resSlot;
      const receipt=()=>{
        const afterSlot=scope.slot(slot), cursor=scope.cursor();
        if (!sameCursorOrNull(cursor,win.selectedItem??null)) return null;
        if (action==='click') {
          if (isCraftingResultSlot) {
            if (!tookCraftingOutput(beforeSlot,beforeCursor,afterSlot,cursor)) return null;
          } else if ((sameCursorOrNull(beforeSlot,afterSlot) && sameCursorOrNull(cursor,beforeCursor)) ||
                     !stacksBalance(beforeSlot,beforeCursor,afterSlot,cursor)) return null;
          return diffSlotSnapshots(beforeSlots,captureScopedSlots(scope,[slot]));
        }
        if (!sameCursorOrNull(cursor,beforeCursor) || afterSlot && !sameItemType(afterSlot,beforeSlot)) return null;
        const moved=beforeSlot.count-(afterSlot?.count??0);
        if (moved<=0) return null;
        const gains=[];
        let gained=0;
        for (const i of eligibleDestSlots) {
          const before=beforeSlots.get(i), after=scope.slot(i);
          if (sameItemType(after,beforeSlot) && (!before || sameItemType(before,beforeSlot)) &&
              after.count>(before?.count??0)) {
            gains.push(i);
            gained+=after.count-(before?.count??0);
          }
        }
        if (isCraftingResultSlot ? gained<moved : gained!==moved) return null;
        const matched=[slot,...gains];
        return diffSlotSnapshots(new Map(matched.filter(i=>beforeSlots.has(i)).map(i=>[i,beforeSlots.get(i)])),
          captureScopedSlots(scope,matched));
      };
      let changedSlots;
      const gotReceipt=await driver.inventoryEvidence(scope,()=>
        scope.valid() && scope.initialized() && s.slotReceipt>at && (changedSlots=receipt())!==null);
      if (!gotReceipt || !scope.valid()) return unknownCursor('cursor_unknown',{dispatch:'sent'});
      if (mutation) op.mutationRecord?.confirmMutation?.(mutation);
      const afterCursor=scope.cursor();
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
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from === to || from < 0 || to < 0 || from >= totalSlots || to >= totalSlots) {
      throw wholeNotSent(error(E.BAD_ARGUMENT, 'Window move requires distinct valid from and to slot indices.', undefined));
    }
    if (!(await driver.inventoryReady(scope))) {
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
      } as any);
      if (!refCheck.ok) return blocked(refCheck.reason);
    }
    const moveCount = args.count ?? source.count;
    if (!Number.isSafeInteger(moveCount) || moveCount < 1 || moveCount > source.count) {
      throw wholeNotSent(error(E.BAD_ARGUMENT, `Invalid move count ${moveCount}.`, undefined));
    }
    const maxStack = resolveMaxStackSize(target ?? source, driver.data);
    if ((target && (itemVariantKey(target) !== itemVariantKey(source) || target.count + moveCount > maxStack)) || moveCount > maxStack) {
      return blocked('target_slot_full');
    }

    const transferred=[from,to];
    const beforeSlots=captureScopedSlots(scope,transferred);
    const changes=()=>diffSlotSnapshots(beforeSlots,captureScopedSlots(scope,transferred));

    try {
      await driver.moveInventoryStack(scope, from, to, moveCount, source, target);
      if (!scope.valid()) return unknownCursor('window_stale',{dispatch:'sent'});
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
    } catch (err: any) {
      checkSignal(op.signal);
      if (driver.epoch !== epoch || driver.session !== s || s.ended) {
        throw error(E.EPOCH_STALE, 'Body generation changed.', undefined);
      }
      if (err instanceof ContractError && (err.code === E.INTERRUPTED || err.code === E.EPOCH_STALE)) {
        throw err;
      }
      if (err?.details?.reason === 'result_slot_atomic_take_only') {
        return blocked('result_slot_atomic_take_only');
      }
      if (err?.details?.cursorRecovered) {
        if (!scope.valid() || (scope.cursor() ?? null) !== null || (win.selectedItem ?? null) !== null) {
          return unknownCursor('cursor_unknown');
        }
        const changedSlots=changes();
        const cleanRollback = changedSlots.length === 0;
        return {
          status: cleanRollback ? 'blocked' : 'partial',
          dispatch: 'sent',
          effects: cleanRollback ? FX.CONFIRMED : FX.PARTIAL,
          ...(cleanRollback ? { confirmed: false } : {}),
          reason: err.details.reason ?? 'window_move_failed',
          cursor: null,
          changedSlots,
        };
      }
      if (err?.details?.cursorKnownEmpty) {
        return {
          status: 'unconfirmed',
          effects: FX.UNKNOWN,
          reason: err.details.reason ?? 'window_move_unconfirmed',
          cursor: null,
          cursorUnknown: false,
        };
      }
      return scope.sent ? unknownCursor('cursor_unknown') : blocked('window_move_not_sent');
    }
  },'mc.window');
}
