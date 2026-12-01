import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import { diffSlotSnapshots, playerWindowSlot } from '../inventory/player-slots.js';
import { itemVariantKey, resolveMaxStackSize, STORAGE_SLOTS_END, STORAGE_SLOTS_START } from '../inventory/capacity.js';
import { check as checkSignal, error, wholeNotSent } from '../world/driver-helpers.js';

function blocked(reason, extra = {}) {
  return { status: 'blocked', dispatch: 'notSent', effects: FX.CONFIRMED, reason, ...extra };
}

function unknownCursor(reason = 'cursor_unknown', extra = {}) {
  return { status: 'unconfirmed', effects: FX.UNKNOWN, reason, cursorUnknown: true, ...extra };
}

function resolveWindowState(driver) {
  const bot = driver.session?.bot;
  const win = bot?.currentWindow ?? null;
  const current = driver.ledger.current;
  const isPlayerInventory = !win;
  const id = win ? win.id : 0;
  const type = win?.type ? String(win.type).replace(/^minecraft:/, '') : 'player';
  const properties = current?.properties ? Object.fromEntries(current.properties) : {};
  const containerSlots = current?.containerSlots
    ? current.containerSlots
        .map((s, slot) => (s ? { slot, ...structuredClone(s) } : null))
        .filter(Boolean)
    : [];
  const inventoryStart = win?.inventoryStart ?? STORAGE_SLOTS_START;
  const playerSlots = [...driver.ledger.slots.entries()].map(([slot, entry]) => ({
    ...structuredClone(entry),
    slot,
    windowSlot: playerWindowSlot(slot, inventoryStart, !isPlayerInventory),
  }));
  const craftingSlots = isPlayerInventory
    ? [...driver.ledger.craftingSlots.entries()].map(([slot, entry]) => ({
        slot,
        ...structuredClone(entry),
      }))
    : [];
  const armorSlots = [...driver.ledger.armorSlots.entries()].map(([slot, entry]) => ({
    slot,
    ...structuredClone(entry),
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
    isPlayerInventory,
    id,
    type,
    title: typeof win?.title === 'string' ? win.title : null,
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

/**
 * Pure read-only snapshot of the current player or open container/workstation window.
 */
export function inspectWindow(driver) {
  return resolveWindowState(driver);
}

function captureScopedSlots(scope, slots) {
  const map = new Map();
  for (const i of slots) {
    const item = scope.slot(i);
    if (item) map.set(i, item);
  }
  return map;
}

function stacksBalance(beforeSlot,beforeCursor,afterSlot,afterCursor) {
  const before=[beforeSlot,beforeCursor], after=[afterSlot,afterCursor];
  const count=(list,item)=>list.reduce((sum,s)=>sum+(sameItemType(s,item)?s.count:0),0);
  return [...before,...after].every(item=>!item || count(before,item)===count(after,item));
}

function sameItemType(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.name && b.name) return itemVariantKey(a) === itemVariantKey(b);
  return (a.name ?? null) === (b.name ?? null) && (a.itemId ?? null) === (b.itemId ?? null) && (a.damage ?? null) === (b.damage ?? null);
}

function sameCursorOrNull(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.count === b.count && sameItemType(a, b);
}

function tookCraftingOutput(beforeSlot, beforeCursor, afterSlot, cursor) {
  return beforeSlot && sameItemType(cursor, beforeSlot) &&
    (!beforeCursor || sameItemType(beforeCursor, beforeSlot)) &&
    cursor.count === (beforeCursor?.count ?? 0) + beforeSlot.count &&
    (!afterSlot || sameCursorOrNull(afterSlot, beforeSlot));
}

function assertWindowHandleMatches(driver, win, args) {
  if (args.windowId !== undefined) {
    const actualId = win ? win.id : 0;
    if (args.windowId !== actualId) return false;
  }
  if (args.generation !== undefined && args.generation !== driver.ledger.windowGeneration) {
    return false;
  }
  return true;
}

export function inferCraftingResultSlot(win, isPlayerInv) {
  if (Number.isInteger(win?.craftingResultSlot)) return win.craftingResultSlot;
  if (isPlayerInv) return 0;
  const type = String(win?.type ?? '');
  if (/crafting/i.test(type)) return 0;
  if (/stonecutter/i.test(type)) return 1;
  if (/(furnace|blast_furnace|smoker|anvil|grindstone|merchant|villager|smithing|cartography)/i.test(type)) return 2;
  if (/loom/i.test(type)) return 3;
  return -1;
}

function equippableArmorOrOffhandSlot(item) {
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
function eligibleQuickMoveDestSlots(win, isPlayerInventory, sourceSlot, totalSlots) {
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

  const dest = new Set();
  const addRange = (start, end, excludeSlot = -1) => {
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
export async function executeWindow(driver, args = {}, ctx = {}) {
  const action = args.action;
  if (!['click', 'quickMove', 'move', 'craft', 'close'].includes(action)) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Param "action" must be click, quickMove, move, craft, or close.'));
  }

  if (action === 'craft' && (typeof args.item !== 'string' || !args.item.trim())) {
    throw wholeNotSent(error(E.BAD_ARGUMENT, 'Window craft action requires a non-empty item name.'));
  }

  return driver.operation(ctx, async (op) => {
    const { bot, epoch } = op;
    const s = driver.session;
    const win = bot.currentWindow ?? bot.inventory;

    if (!assertWindowHandleMatches(driver, bot.currentWindow, args)) {
      return blocked('window_stale');
    }

    if (action === 'craft') {
      const count = args.count ?? 1;
      const useTable = args.useTable ?? true;
      if (bot.currentWindow && (!useTable || !/crafting/i.test(String(bot.currentWindow.type ?? '')))) {
        return blocked('window_busy');
      }
      const res = await driver.craft(
        { item: args.item.trim(), count, useTable },
        { ...ctx, signal: op.signal, guard: op.guard, mutationRecord: op.mutationRecord }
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
          throw error(E.EPOCH_STALE, 'Body generation changed.');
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

    const totalSlots = win === bot.inventory ? STORAGE_SLOTS_END + 2 : (win.slots?.length ?? STORAGE_SLOTS_START + 36);

    if (action === 'click' || action === 'quickMove') {
      const slot = args.slot;
      if (!Number.isSafeInteger(slot) || slot < 0 || slot >= totalSlots) {
        throw wholeNotSent(error(E.BAD_ARGUMENT, `Window slot ${slot} out of bounds.`));
      }
      const mode = action === 'quickMove' ? 1 : (args.mode ?? 0);
      const button = action === 'quickMove' ? 0 : (args.button === 'right' ? 1 : 0);
      const eligibleDestSlots = action==='quickMove'
        ? eligibleQuickMoveDestSlots(win,win===bot.inventory,slot,totalSlots) : new Set();
      const beforeCursor = scope.cursor();
      const beforeSlot = scope.slot(slot);
      const predSlot = win.slots?.[slot] ?? null;
      const predCursor = win.selectedItem ?? null;
      if (!sameCursorOrNull(beforeSlot, predSlot) || !sameCursorOrNull(beforeCursor, predCursor)) {
        return blocked('inventory_changed');
      }
      if (action === 'quickMove' && !beforeSlot) {
        return blocked('empty_slot');
      }

      if (action==='quickMove' && win===bot.inventory && slot>=STORAGE_SLOTS_START && slot<=STORAGE_SLOTS_END) {
        const equipSlot=equippableArmorOrOffhandSlot(beforeSlot);
        if (equipSlot!=null && !scope.slot(equipSlot)) eligibleDestSlots.add(equipSlot);
      }
      const beforeSlots=captureScopedSlots(scope,[slot,...eligibleDestSlots]);
      const at = s.slotReceipt;
      let pin, dispatched, mutation, clickFailed = false;
      const dispatchClick = async (pinned) => {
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

      const isCraftingResultSlot=slot===0 && (win===bot.inventory || /crafting/i.test(String(win.type??'')));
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
      return {
        status: 'ok',
        effects: FX.CONFIRMED,
        action,
        slot,
        changedSlots,
        cursor: afterCursor ? structuredClone(afterCursor) : null,
      };
    }

    // action === 'move'
    const { from, to } = args;
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from === to || from < 0 || to < 0 || from >= totalSlots || to >= totalSlots) {
      throw wholeNotSent(error(E.BAD_ARGUMENT, 'Window move requires distinct valid from and to slot indices.'));
    }
    if (!(await driver.inventoryReady(scope))) {
      return unknownCursor('cursor_unknown');
    }
    const source = scope.slot(from);
    const target = scope.slot(to);
    if (!source) return blocked('missing_item');
    const moveCount = args.count ?? source.count;
    if (!Number.isSafeInteger(moveCount) || moveCount < 1 || moveCount > source.count) {
      throw wholeNotSent(error(E.BAD_ARGUMENT, `Invalid move count ${moveCount}.`));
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
      return {
        status: 'ok',
        effects: FX.CONFIRMED,
        action: 'move',
        from,
        to,
        count: moveCount,
        changedSlots: changes(),
        cursor: null,
      };
    } catch (err) {
      checkSignal(op.signal);
      if (driver.epoch !== epoch || driver.session !== s || s.ended) {
        throw error(E.EPOCH_STALE, 'Body generation changed.');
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
