import type { DriverSession, MineflayerDriverHost } from '../driver-types.js';
import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import { deriveOperationContext } from '../action-txn.js';
import { notSent, uncertain } from '../placement-verifier.js';
import { inferCraftingResultSlot } from '../v5/window-executor.js';
import { toUpdateSlotItem } from './player-slots.js';
import { planMinimalMoveClicks } from './window-clicks.js';
import { STORAGE_SLOTS_END, STORAGE_SLOTS_START, itemVariantKey, resolveMaxStackSize } from './capacity.js';
import {
  DIG_CLICK_TIMEOUT,
  DRAINING_CONTAINERS,
  PROCESSING_CONTAINERS,
  abortable,
  check,
  dispatchInput,
  error,
  waitForDriverCondition,
  withCount,
} from '../world/driver-helpers.js';

export const sameStack = (a: any, b: any) => {
  const left = a ?? null, right = b ?? null;
  return left == null || right == null ? left === right : left.count === right.count && itemVariantKey(left) === itemVariantKey(right);
};

export function decodeSlotStack(bot: any, wire: any) {
  if (!wire || wire.present === false || wire.itemId == null || !(wire.itemCount > 0)) return null;
  const registry = bot.registry;
  if (registry?.type === 'pc' && typeof registry.supportFeature === 'function') {
    const item = toUpdateSlotItem(bot, wire);
    if (!item?.name) return null;
    const { name, count, nbt, enchants, durabilityUsed, customName, metadata, stackSize } = item;
    return {
      name, count, nbt,
      ...(enchants.length && { enchants }),
      ...(durabilityUsed > 0 && { durabilityUsed }),
      ...(customName != null && { customName }),
      ...(metadata && { metadata }),
      ...(stackSize && { stackSize }),
    };
  }
  const name = registry.items[wire?.itemId]?.name;
  return name && wire?.itemCount > 0 ? { name, count: wire.itemCount, nbt: wire.nbtData ?? null } : null;
}

export function closeAbandonedPacketWindow(s: DriverSession | null | Record<string, any>, bot: any, windowId: number | null | undefined): boolean {
  if (windowId == null || typeof bot?._client?.write !== 'function') return false;
  const winState = s ? ((s as DriverSession).window ?? s) : null;
  const prev = winState ? winState.closingWindowId : null;
  if (winState) winState.closingWindowId = windowId;
  try {
    return bot._client.write('close_window', { windowId }) !== false;
  } catch {
    return false;
  } finally {
    if (winState) winState.closingWindowId = prev;
  }
}

export function closeWindowSafely(s: DriverSession | null | Record<string, any>, bot: any, win: any): boolean {
  if (!win) return true;
  if (bot?.currentWindow !== win) return false;
  if (typeof win.close !== 'function' && typeof bot?.closeWindow !== 'function') return false;
  const winState = s ? ((s as DriverSession).window ?? s) : null;
  const prev = winState ? winState.closingWindowId : null;
  const prevTracker = winState ? winState.closingWindowTracker : null;
  const tracker = { sawWrite: false, failed: false };
  const client = bot?._client;
  const currentWrite = typeof client?.write === 'function' ? client.write : null;
  const needsWriteSpy = Boolean(currentWrite && (!winState || currentWrite !== winState.gatedWrite));
  const spyWrite = needsWriteSpy ? (type: any, data: any, ...rest: any[]) => {
    let out;
    try { out = currentWrite.call(client, type, data, ...rest); }
    catch (err) {
      if (type === 'close_window') { tracker.sawWrite = true; tracker.failed = true; }
      throw err;
    }
    if (type === 'close_window') {
      tracker.sawWrite = true;
      if (out === false) tracker.failed = true;
    }
    return out;
  } : null;
  if (winState) {
    winState.closingWindowId = win.id;
    winState.closingWindowTracker = tracker;
  }
  if (spyWrite) client.write = spyWrite;
  try {
    const res = typeof win.close === 'function' ? win.close() : bot.closeWindow(win);
    Promise.resolve(res).catch(() => {});
    return res !== false && !tracker.failed;
  } catch { return false; }
  finally {
    if (spyWrite && client.write === spyWrite) client.write = currentWrite;
    if (winState) {
      winState.closingWindowId = prev;
      winState.closingWindowTracker = prevTracker;
    }
  }
}

export class WindowTransport {
  readonly driver: MineflayerDriverHost;

  constructor(driver: MineflayerDriverHost) {
    this.driver = driver;
  }

  recordOpenedContainerSnapshot(
    s: any,
    opened = s?.lastOpenedContainer,
    win = s?.bot?.currentWindow,
    active = this.driver.ledger.current,
  ): any {
    if (!opened || opened.epoch !== this.driver.epoch) return null;
    if (!win || !active || active.window !== win || active.generation !== this.driver.ledger.windowGeneration || !Array.isArray(active.containerSlots)) return null;
    if (opened.windowId != null && active.id !== opened.windowId) return null;
    if (opened.generation != null && active.generation != null && opened.generation !== active.generation) return null;
    const rec = this.driver.containerMemory.recordSnapshot({
      epoch: this.driver.epoch,
      dimension: opened.dimension ?? s?.bot?.game?.dimension ?? 'overworld',
      pos: opened.pos,
      partnerPos: opened.partnerPos ?? null,
      title: win.title ?? null,
      containerType: opened.block ?? this.driver.rawBlock?.(opened.pos)?.name ?? win.type ?? null,
      slots: active.containerSlots,
      updatedAt: Date.now(),
    });
    if (rec) {
      this.driver.emit('container_observed', {
        epoch: rec.epoch,
        dimension: rec.dimension,
        pos: rec.canonicalPos,
        canonicalPos: rec.canonicalPos,
        partnerPos: rec.partnerPos ?? null,
        title: rec.title ?? null,
        containerType: rec.containerType ?? null,
        slots: rec.slots ?? [],
        updatedAt: rec.updatedAt,
      });
    }
    return rec;
  }

  captureSlotPacket(s: any, bot: any, p: any, bulk: any, inventory: any, armor: any, crafting = false) {
    const winState = s.window ?? s;
    const owner = this.driver.ledger.current, win = bot.currentWindow;
    const active = owner?.window === win && win != null && owner.generation === this.driver.ledger.windowGeneration ? owner : null;
    // Decode from the packet, never from the Mineflayer window prediction.
    const read = (i: any) => decodeSlotStack(bot, i);
    const enrich = (slots: any, seq: any) => {
      for (const [slot, row] of slots) {
        if (!row.name || row.seq !== seq) continue;
        const itemId = bot.registry.itemsByName[row.name]?.id;
        const decoded = read({ present: true, itemId, itemCount: row.count, nbtData: row.nbt });
        if (decoded) slots.set(slot, { ...row, ...decoded });
      }
    };
    if (bot.registry.type === 'pc' && typeof bot.registry.supportFeature === 'function') {
      if (inventory) enrich(this.driver.ledger.slots, this.driver.ledger.seq);
      if (armor) enrich(this.driver.ledger.armorSlots, this.driver.ledger.armorSeq);
    }
    let observed = inventory || crafting || armor;
    let containerUpdated = false;
    if (bulk) {
      if (active && p.windowId === active.id && !active.needsContents && p.items.length === win.slots.length) {
        active.containerSlots = p.items.slice(0, win.inventoryStart).map(read);
        if (p.carriedItem !== undefined) active.cursor = read(p.carriedItem);
        else if (active.cursor === undefined) active.cursor = null;
        observed = true;
        containerUpdated = true;
      } else if (!win && p.windowId === 0) {
        if (p.carriedItem !== undefined) winState.playerCursor = read(p.carriedItem);
        else if (winState.playerCursor === undefined) winState.playerCursor = null;
        observed = true;
      }
    } else if (p.windowId === -1 && p.slot === -1) {
      if (active) active.cursor = read(p.item);
      else if (!win) winState.playerCursor = read(p.item);
      observed = true;
    } else if (active && p.windowId === active.id && active.containerSlots && p.slot >= 0 && p.slot < win.inventoryStart) {
      active.containerSlots[p.slot] = read(p.item);
      observed = true;
      containerUpdated = true;
    }
    if (containerUpdated) this.recordOpenedContainerSnapshot(s, winState.lastOpenedContainer, win, active);
    if (observed) this.driver.emit('inventoryReceipt', {
      epoch: this.driver.epoch, seq: ++winState.slotReceipt,
      windowId: p.windowId, inventory, bulk, generation: this.driver.ledger.windowGeneration,
    });
  }

  inventoryWindow(window: any, op: any) {
    const { bot, epoch } = op, s = this.driver.session, ledger = this.driver.ledger, player = window === bot.inventory;
    const owner = player ? null : ledger.current, generation = ledger.windowGeneration;
    const valid = () => this.driver.session === s && this.driver.epoch === epoch && ledger.windowGeneration === generation && (player
      ? !bot.currentWindow : Boolean(owner && owner.window === window && ledger.current === owner && bot.currentWindow === window));
    const top = player ? 0 : window.inventoryStart;
    const storageCount = STORAGE_SLOTS_END - STORAGE_SLOTS_START + 1;
    return {
      window, valid, owner, player, top, op, s, generation, sent: false,
      slot: (i: any) => player ? ledger.item(i) ?? null : i < top ? owner?.containerSlots?.[i] ?? null :
        i < top + storageCount ? ledger.item(STORAGE_SLOTS_START + i - top) ?? null : null,
      cursor: () => (player ? s?.playerCursor : owner?.cursor) ?? null,
      initialized: () => player ? !ledger.inventoryStateStale : Boolean(owner?.containerSlots),
    };
  }

  async withPinnedWindowClick(scope: any, fn: any) {
    const s = scope.s ?? this.driver.session, bot = scope.op?.bot ?? s?.bot;
    const winState = s ? (s.window ?? s) : null;
    const pin = {
      window: scope.window,
      isPlayer: scope.player,
      windowId: scope.player ? 0 : scope.window.id,
      generation: scope.generation ?? this.driver.ledger.windowGeneration,
      blocked: false,
      sent: false,
    };
    const prev = winState ? winState.activeWindowClick : null;
    if (winState) winState.activeWindowClick = pin;
    const hadLastDigTime = Boolean(bot && Object.prototype.hasOwnProperty.call(bot, 'lastDigTime'));
    const prevLastDigTime = bot?.lastDigTime;
    if (bot && prevLastDigTime != null && Number.isFinite(prevLastDigTime) && (Date.now() - prevLastDigTime) < DIG_CLICK_TIMEOUT) {
      bot.lastDigTime = 0;
    }
    try {
      return await fn(pin);
    } finally {
      if (bot && prevLastDigTime !== undefined) {
        if (hadLastDigTime) bot.lastDigTime = prevLastDigTime;
        else delete bot.lastDigTime;
      }
      if (pin.sent) {
        scope.sent = true;
        if (scope.op) scope.op._mutated = true;
      }
      if (winState && winState.activeWindowClick === pin) winState.activeWindowClick = prev;
    }
  }

  async withDynamicWindowClick({ allowedType = null }: Record<string, any> = {}, op: any, fn: any) {
    const { bot } = op;
    if (bot.currentWindow) {
      if (allowedType && !allowedType.test(String(bot.currentWindow.type ?? ''))) {
        throw notSent(error(E.BODY_BUSY, 'Unexpected window already open.'));
      }
      return this.withPinnedWindowClick(this.inventoryWindow(bot.currentWindow, op), fn);
    }
    const s = this.driver.session;
    const winState = s ? (s.window ?? s) : null;
    const pin: {
      window: any;
      isPlayer: boolean;
      windowId: any;
      generation: number | null;
      pendingOpen: boolean;
      blocked: boolean;
      closed: boolean;
      clientClosed: boolean;
      sent: boolean;
      armResult?: any;
    } = {
      window: null,
      isPlayer: false,
      windowId: null,
      generation: null,
      pendingOpen: true,
      blocked: false,
      closed: false,
      clientClosed: false,
      sent: false,
    };
    const onWinOpen = (win: any) => {
      if (!pin.blocked && !pin.window && (!allowedType || allowedType.test(String(win?.type ?? '')))) {
        if (win === bot.currentWindow) this.driver.ledger.bindWindow(win);
        pin.window = win;
        pin.windowId = win.id;
        pin.generation = this.driver.ledger.windowGeneration;
        pin.pendingOpen = false;
      } else {
        pin.blocked = true;
      }
    };
    const onWinClose = (win: any) => {
      if (pin.window && win === pin.window) {
        pin.closed = true;
        if (!pin.clientClosed) pin.blocked = true;
      }
    };
    const prev = winState ? winState.activeWindowClick : null;
    if (winState) winState.activeWindowClick = pin;
    if (typeof bot.on === 'function') {
      bot.on('windowOpen', onWinOpen);
      bot.on('windowClose', onWinClose);
    }
    try {
      return await fn(pin);
    } finally {
      const off = (ev: any, handler: any) => {
        if (typeof bot.off === 'function') bot.off(ev, handler);
        else bot.removeListener?.(ev, handler);
      };
      off('windowOpen', onWinOpen);
      off('windowClose', onWinClose);
      if (pin.sent) op._mutated = true;
      if (winState && winState.activeWindowClick === pin) winState.activeWindowClick = prev;
    }
  }

  inventoryWaitMs(op: any, maximum = 1100) {
    return Math.max(0, Math.min(maximum, (op.deadlineMs ?? Infinity) - performance.now()));
  }

  async syncWindowOnce(window: any, { bot, guard, signal }: Record<string, any>, timeoutMs = 1500) {
    if (!bot._syncWindow || timeoutMs <= 0) return { timedOut: false };
    const s = this.driver.session;
    const winState = s ? (s.window ?? s) : null;
    const isPlayer = Boolean(bot.inventory && window === bot.inventory);
    const syncPin = {
      window,
      isPlayer,
      windowId: isPlayer ? (window?.id ?? 0) : window?.id,
      generation: this.driver.ledger.windowGeneration,
    };
    const prevSync = winState ? winState.activeSyncWindow : null;
    if (winState) winState.activeSyncWindow = syncPin;
    const owned: any[] = [];
    const prev = new Map();
    let depth = 0;
    for (const m of ['once', 'on', 'addListener']) {
      if (typeof bot[m] !== 'function') continue;
      prev.set(m, Object.getOwnPropertyDescriptor(bot, m));
      const orig = bot[m];
      bot[m] = function (this: any, ev: any, fn: any, ...rest: any[]) {
        if (depth === 0 && typeof fn === 'function') owned.push([ev, fn]);
        depth++;
        try { return orig.call(this, ev, fn, ...rest); }
        finally { depth--; }
      };
    }
    let timer, timedOut = false, syncSettled = false, failed = false, sync;
    try { sync = Promise.resolve(bot._syncWindow(window)); }
    catch (err) { sync = Promise.reject(err); }
    finally {
      for (const [m, desc] of prev) {
        if (desc) Object.defineProperty(bot, m, desc);
        else delete bot[m];
      }
    }
    sync.then(() => { syncSettled = true; }, () => { syncSettled = true; });
    try {
      await abortable(Promise.race([
        sync,
        new Promise<void>(resolve => { timer = setTimeout(() => { timedOut = true; resolve(); }, timeoutMs); }),
      ]), signal);
    } catch (err) {
      if (signal.aborted) throw err;
      failed = true;
      /* Only inbound packets can supply missing evidence. */
    } finally {
      clearTimeout(timer);
      if (winState && winState.activeSyncWindow === syncPin) winState.activeSyncWindow = prevSync;
      const remove = bot.removeListener ?? bot.off;
      if (!syncSettled && typeof remove === 'function') {
        for (const [ev, fn] of owned) remove.call(bot, ev, fn);
      }
      sync.catch(() => {});
    }
    guard();
    return failed ? { timedOut, failed: true } : { timedOut };
  }

  async syncEvidence(window: any, op: any, timeoutMs = 1500) {
    await this.syncWindowOnce(window, op, timeoutMs);
  }

  async syncPlayerInventory(op: any, ready: any = null, timeoutMs = 1500) {
    const { bot } = op;
    if (!bot._syncWindow) return;
    const deadline = Date.now() + timeoutMs;
    const isReady = () => !bot.inventory?.selectedItem && (!ready || ready());
    const events = [
      [this.driver, 'serverInventory'], [this.driver, 'serverEquipment'], [this.driver, 'epoch'],
      [bot, 'heldItemChanged'], [bot, 'setWindowItems:0'], [bot, 'windowOpen'], [bot, 'windowClose'],
    ];
    for (let attempt = 0; attempt < 3; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const { timedOut } = await this.syncWindowOnce(bot.inventory, op, remaining);
      if (isReady() || timedOut) break;
      if (attempt >= 2) break;
      const pauseMs = Math.min(50, Math.max(1, deadline - Date.now()));
      if (pauseMs <= 0) break;
      await this._waitForCondition(op, isReady, pauseMs, events);
      if (isReady()) break;
      if (!bot.inventory?.selectedItem) {
        const extraMs = Math.min(50, Math.max(1, deadline - Date.now()));
        if (extraMs > 0) await this._waitForCondition(op, isReady, extraMs, events);
        break;
      }
    }
  }

  closeAbandonedPacketWindow(s: DriverSession | null, bot: any, windowId: number) {
    return closeAbandonedPacketWindow(s, bot, windowId);
  }

  closeWindowSafely(s: DriverSession | null, bot: any, win: any) {
    return closeWindowSafely(s, bot, win);
  }

  _waitForCondition(op: any, checkFn: () => boolean, timeoutMs: number, events: any) {
    return typeof this.driver.waitForCondition === 'function'
      ? this.driver.waitForCondition(op, checkFn, timeoutMs, events)
      : waitForDriverCondition(op, checkFn, timeoutMs, events);
  }

  async inventoryEvidence(scope: any, checkFn: any) {
    const { op, window, valid } = scope;
    if (valid() && checkFn()) return true;
    if (valid()) await this.syncEvidence(window, op, this.inventoryWaitMs(op, 700));
    return this._waitForCondition(op, () => !valid() || checkFn(), this.inventoryWaitMs(op, 400), [[this.driver, 'inventoryReceipt'],
      [op.bot, 'windowOpen'], [op.bot, 'windowClose']]).then(() => valid() && checkFn());
  }

  async inventoryReady(scope: any) {
    const ready = () => scope.initialized() && (scope.cursor() ?? null) === null && !scope.window.selectedItem;
    return this.inventoryEvidence(scope, ready);
  }

  async _pinAndSendWindowClick(scope: any, index: any, button: any, mode: any, onDispatch: any = null, onAccepted: any = null) {
    const { op } = scope;
    op.guard();
    await this.withPinnedWindowClick(scope, async (pin: any) => {
      const declined = (message: any) => pin.sent || scope.sent ? uncertain(null, message) : notSent(error(E.BODY_BUSY, message));
      const sent = dispatchInput(op, () => {
        onDispatch?.();
        return op.bot.clickWindow(index, button, mode);
      });
      if (sent === false) throw declined('Inventory click was declined.');
      if (!pin.blocked || pin.sent) onAccepted?.();
      op._mutated = true;
      try {
        if (pin.blocked) this.driver.track(sent);
        else await op.wait(sent);
      } finally {
        if (pin.blocked) throw declined('Inventory window changed during the click.');
      }
    });
    scope.sent = true;
    op.guard();
  }

  async inventoryClick(scope: any, index: any, button: any, mode: any, after: any, cursor: any, onDispatch: any = null) {
    const { op, window, s, valid } = scope;
    op.guard();
    if (!valid() || this.inventoryWaitMs(op) <= 0) throw notSent(error(E.BODY_BUSY, 'Inventory window changed before the click.'));
    if (index !== -999 && !sameStack(scope.slot(index), window.slots?.[index] ?? null) ||
       !sameStack(scope.cursor(), window.selectedItem ?? null))
      throw notSent(error(E.BODY_BUSY, 'Inventory prediction disagrees with the current receipt.'));
    const at = s.slotReceipt;
    let mutation;
    await this._pinAndSendWindowClick(scope, index, button, mode, onDispatch, () => {
      mutation = op.mutationRecord?.beginMutation?.({ kind: 'window_click', slot: index });
    });
    if (!await this.inventoryEvidence(scope, () => s.slotReceipt > at && sameStack(scope.cursor(), cursor) &&
        (index === -999 || sameStack(scope.slot(index), after))))
      throw uncertain(null, 'Inventory click did not receive the expected slot and cursor state.');
    if (mutation) op.mutationRecord?.confirmMutation?.(mutation);
  }

  async dispatchRawWindowClick(scope: any, index: any, button: any, mode: any, onAccepted: any = null) {
    return this._pinAndSendWindowClick(scope, index, button, mode, null, onAccepted);
  }

  async moveInventoryStack(scope: any, from: any, to: any, count: any, source: any, target: any) {
    const { op, window, valid } = scope;
    const { bot } = op;
    const resultSlot = inferCraftingResultSlot(window, scope.player);
    if (resultSlot >= 0 && from === resultSlot && source && count < source.count) {
      throw notSent(new ContractError(E.BODY_BUSY, 'Result slot only supports full-stack atomic take.', {
        details: { reason: 'result_slot_atomic_take_only', dispatch: 'notSent', effects: FX.CONFIRMED },
      }));
    }
    if (!sameStack(scope.slot(from), source) || !sameStack(scope.slot(to), target) || (scope.cursor() ?? null) !== null)
      throw notSent(error(E.BODY_BUSY, 'Source, destination or cursor changed before transfer.'));
    if (!sameStack(scope.slot(from), window.slots?.[from] ?? null) || (window.selectedItem ?? null) !== null)
      throw notSent(error(E.BODY_BUSY, 'Inventory prediction disagrees with the current receipt.'));

    const winType = String(window?.type ?? '').replace(/^minecraft:/, '');
    const containerBound = window.inventoryStart ?? 0;
    const isProcessingDest = !scope.player && PROCESSING_CONTAINERS.has(winType) && (to === 0 || to === 1);
    const isDrainingDest = !scope.player && DRAINING_CONTAINERS.has(winType) && to < containerBound;
    const trackDestWitness = isProcessingDest || isDrainingDest;
    const totalSlots = scope.player ? STORAGE_SLOTS_END + 2 : (window.slots?.length ?? STORAGE_SLOTS_START + 36);
    const beforeTo = target?.count ?? 0;
    const beforeOutputCount = isProcessingDest && to === 0 ? (scope.slot(2)?.count ?? 0) : 0;
    const beforeProps = new Map(scope.owner?.properties ?? []);
    const sourceKey = itemVariantKey(source);
    let evidenceArmed = false, sawFullDestIncrease = false, sawFuelIgnition = false;
    const onEvidenceSlot = () => {
      if (!evidenceArmed || sawFullDestIncrease) return;
      const curTo = scope.slot(to);
      if (curTo && (curTo.count ?? 0) >= beforeTo + count && itemVariantKey(curTo) === sourceKey) sawFullDestIncrease = true;
    };
    const onEvidenceProp = (ev: any) => {
      if (!evidenceArmed || sawFuelIgnition || to !== 1) return;
      if (ev?.epoch !== this.driver.epoch || ev?.windowId !== window.id) return;
      const prevBurn = beforeProps.get(0) ?? 0;
      if ((ev.property === 0 && ev.value > prevBurn) || (prevBurn === 0 && ev.property === 1 && ev.value > 0)) {
        sawFuelIgnition = true;
      }
    };
    if (trackDestWitness) {
      this.driver.on('inventoryReceipt', onEvidenceSlot);
      if (isProcessingDest) this.driver.on('windowProperty', onEvidenceProp);
    }
    const expectedFrom = withCount(source, source.count - count);
    const expectedTo = withCount(source, beforeTo + count);
    const moveVerified = () => {
      if ((scope.cursor() ?? null) !== null || (window.selectedItem ?? null) !== null) return false;
      const afterFrom = scope.slot(from), afterTo = scope.slot(to);
      if (!sameStack(afterFrom, expectedFrom)) return false;
      if (!trackDestWitness) return sameStack(afterTo, expectedTo);
      const toCount = afterTo?.count ?? 0;
      if (toCount > 0 && itemVariantKey(afterTo) !== sourceKey) return false;
      if (toCount === beforeTo + count || sawFullDestIncrease) return true;
      if (isDrainingDest) return toCount <= beforeTo + count && sawFullDestIncrease;
      if (toCount > beforeTo + count || toCount < Math.max(0, beforeTo + count - 1)) return false;
      if (to === 0) return (scope.slot(2)?.count ?? 0) > beforeOutputCount;
      return sawFuelIgnition;
    };

    const maxStack = resolveMaxStackSize(target ?? source, this.driver.data);
    const steps = planMinimalMoveClicks(source.count, beforeTo, count, maxStack);
    let mutation;
    const click = (index: any, button: any, mode: any) => this.dispatchRawWindowClick(scope, index, button, mode, () => {
      mutation ??= op.mutationRecord?.beginMutation?.({ kind: 'window_move', from, to });
    });
    let ok = false;
    try {
      evidenceArmed = true;
      for (let i = 0; i < steps.length; i++) {
        if (i === 0 && op.softYieldSignal?.aborted && (scope.cursor() ?? null) === null && (window.selectedItem ?? null) === null) {
          throw notSent(error(E.INTERRUPTED, 'Inventory move yielded to owner.', {
            reason: 'yielded_to_owner',
            dispatch: 'notSent',
            wholeCallNotSent: true,
            effects: FX.CONFIRMED,
          }));
        }
        const step = steps[i];
        const slotIdx = step.target === 'source' ? from : to;
        await click(slotIdx, step.button, step.mode);
        if (i === 0 && steps.length > 1 && step.target === 'source' && (window.selectedItem ?? null) === null && (scope.cursor() ?? null) === null) {
          const click1Budget = Math.min(150, this.inventoryWaitMs(op, 150));
          await this._waitForCondition(op, () => !valid() || (window.selectedItem ?? null) !== null || (scope.cursor() ?? null) !== null, click1Budget,
            [[this.driver, 'inventoryReceipt'], [op.bot, 'windowOpen'], [op.bot, 'windowClose']]);
        }
        if (!valid()) throw uncertain(null, 'Inventory window invalidated mid-transfer.');
      }

      const totalBudget = this.inventoryWaitMs(op, 600);
      const verifyBudget = Math.min(250, Math.floor(totalBudget * 0.65));
      ok = valid() && moveVerified();
      if (!ok && valid() && verifyBudget > 0) {
        const waitEvents = [[this.driver, 'inventoryReceipt'], ...(isProcessingDest ? [[this.driver, 'windowProperty']] : []), [op.bot, 'windowOpen'], [op.bot, 'windowClose']];
        const verifyAbort = new AbortController();
        const verifySignal = AbortSignal.any([op.signal, verifyAbort.signal]);
        const verifyOp = deriveOperationContext(op, {
          signal: verifySignal,
          wait: (p: any) => abortable(this.driver.track(p), verifySignal),
          guard: () => { op.guard(); check(verifySignal); },
        });
        const syncPromise = bot._syncWindow
          ? this.syncEvidence(window, verifyOp, verifyBudget).catch(() => {})
          : Promise.resolve();
        try {
          ok = await this._waitForCondition(op, () => !valid() || moveVerified(), verifyBudget, waitEvents) && valid() && moveVerified();
        } finally {
          verifyAbort.abort();
          await syncPromise;
        }
      }
    } finally {
      if (trackDestWitness) {
        this.driver.off('inventoryReceipt', onEvidenceSlot);
        if (isProcessingDest) this.driver.off('windowProperty', onEvidenceProp);
      }
    }
    if (ok) {
      if (mutation) op.mutationRecord?.confirmMutation?.(mutation);
      return;
    }

    let cursorCleanAtEnd = valid() && (scope.cursor() ?? null) === null && (window.selectedItem ?? null) === null;
    const cursorKnownEmpty = cursorCleanAtEnd;
    let cursorRecovered = false;
    if (!cursorCleanAtEnd && valid()) {
      const heldCursor = scope.cursor() ?? window.selectedItem;
      const resSlot = inferCraftingResultSlot(window, scope.player);
      const isShulkerWin = /shulker/i.test(String(window?.type ?? ''));
      const heldIsShulker = Boolean(heldCursor?.name && (heldCursor.name === 'shulker_box' || String(heldCursor.name).endsWith('_shulker_box')));
      const invStart = scope.player ? STORAGE_SLOTS_START : (Number.isInteger(window.inventoryStart) ? window.inventoryStart : Math.max(0, totalSlots - 36));
      const invEnd = scope.player ? Math.min(totalSlots, STORAGE_SLOTS_END + 1) : totalSlots;
      const isWritableRecoverySlot = (idx: any) => {
        if (idx < 0 || idx >= totalSlots || idx === resSlot) return false;
        if (scope.player) return idx >= STORAGE_SLOTS_START && idx <= STORAGE_SLOTS_END;
        if (isShulkerWin && heldIsShulker && idx < invStart) return false;
        return true;
      };
      const canStackSlot = (idx: any) => {
        if (!isWritableRecoverySlot(idx)) return false;
        const cur = scope.slot(idx) ?? window.slots?.[idx] ?? null;
        if (!cur) return true;
        return heldCursor && itemVariantKey(cur) === itemVariantKey(heldCursor) &&
          cur.count + (heldCursor.count ?? 1) <= resolveMaxStackSize(cur, this.driver.data);
      };
      let recSlot = canStackSlot(from) ? from : null;
      if (recSlot == null) {
        for (let i = invStart; i < invEnd; i++) {
          if (isWritableRecoverySlot(i) && !(scope.slot(i) ?? window.slots?.[i] ?? null)) { recSlot = i; break; }
        }
        if (recSlot == null) {
          for (let i = invStart; i < invEnd; i++) {
            if (canStackSlot(i)) { recSlot = i; break; }
          }
        }
        if (recSlot == null && !scope.player) {
          for (let i = 0; i < invStart; i++) {
            if (isWritableRecoverySlot(i) && !(scope.slot(i) ?? window.slots?.[i] ?? null)) { recSlot = i; break; }
          }
        }
      }
      if (recSlot != null) {
        try {
          await click(recSlot, 0, 0);
          const recBudget = this.inventoryWaitMs(op, 250);
          const cursorClean = () => valid() && (scope.cursor() ?? null) === null && (window.selectedItem ?? null) === null;
          if (!cursorClean() && recBudget > 0) {
            const recAbort = new AbortController();
            const recSignal = AbortSignal.any([op.signal, recAbort.signal]);
            const recOp = deriveOperationContext(op, {
              signal: recSignal,
              wait: (p: any) => abortable(this.driver.track(p), recSignal),
              guard: () => { op.guard(); check(recSignal); },
            });
            const recSync = bot._syncWindow
              ? this.syncEvidence(window, recOp, recBudget).catch(() => {})
              : Promise.resolve();
            try {
              await this._waitForCondition(op, () => !valid() || cursorClean(), recBudget,
                [[this.driver, 'inventoryReceipt'], [op.bot, 'windowOpen'], [op.bot, 'windowClose']]);
            } finally {
              recAbort.abort();
              await recSync;
            }
          }
          cursorRecovered = cursorClean();
        } catch {
          op.guard();
        }
      }
    }
    const reason = cursorKnownEmpty
      ? 'window_move_unconfirmed'
      : cursorRecovered
        ? 'window_move_failed'
        : 'cursor_unknown';
    if (cursorRecovered && mutation) {
      if (sameStack(scope.slot(from), source) && sameStack(scope.slot(to), target))
        op.mutationRecord?.rejectMutation?.(mutation, 'window_move_failed');
      else op.mutationRecord?.confirmMutation?.(mutation);
    }
    const err = uncertain(null, 'Inventory move was not conserved.');
    err.details = { ...((err.details as Record<string, any>) ?? {}), reason, cursorRecovered, cursorKnownEmpty };
    throw err;
  }
}

// Thin compatibility shim for standalone unit tests that spread windowTransportMethods onto mock hosts.
function compatWindowTransport(host: MineflayerDriverHost): WindowTransport {
  const ctrl = new WindowTransport(host);
  const hostMap = host as unknown as Record<string, unknown>;
  const ctrlMap = ctrl as unknown as Record<string, unknown>;
  for (const k of [
    'withPinnedWindowClick',
    'inventoryWaitMs',
    'inventoryEvidence',
    'inventoryReady',
    'syncWindowOnce',
    'syncEvidence',
    'syncPlayerInventory',
  ] as const) {
    const fn = hostMap[k];
    if (typeof fn === 'function' && fn !== (windowTransportMethods as Record<string, unknown>)[k]) {
      ctrlMap[k] = fn.bind(host);
    }
  }
  return ctrl;
}

export const windowTransportMethods = {
  _recordOpenedContainerSnapshot(this: MineflayerDriverHost, ...args: Parameters<WindowTransport['recordOpenedContainerSnapshot']>) {
    return compatWindowTransport(this).recordOpenedContainerSnapshot(...args);
  },
  captureSlotPacket(this: MineflayerDriverHost, ...args: Parameters<WindowTransport['captureSlotPacket']>) {
    return compatWindowTransport(this).captureSlotPacket(...args);
  },
  inventoryWindow(this: MineflayerDriverHost, ...args: Parameters<WindowTransport['inventoryWindow']>) {
    return compatWindowTransport(this).inventoryWindow(...args);
  },
  withPinnedWindowClick(this: MineflayerDriverHost, ...args: Parameters<WindowTransport['withPinnedWindowClick']>) {
    return compatWindowTransport(this).withPinnedWindowClick(...args);
  },
  withDynamicWindowClick(this: MineflayerDriverHost, ...args: Parameters<WindowTransport['withDynamicWindowClick']>) {
    return compatWindowTransport(this).withDynamicWindowClick(...args);
  },
  inventoryWaitMs(this: MineflayerDriverHost, ...args: Parameters<WindowTransport['inventoryWaitMs']>) {
    return compatWindowTransport(this).inventoryWaitMs(...args);
  },
  inventoryEvidence(this: MineflayerDriverHost, ...args: Parameters<WindowTransport['inventoryEvidence']>) {
    return compatWindowTransport(this).inventoryEvidence(...args);
  },
  inventoryReady(this: MineflayerDriverHost, ...args: Parameters<WindowTransport['inventoryReady']>) {
    return compatWindowTransport(this).inventoryReady(...args);
  },
  inventoryClick(this: MineflayerDriverHost, ...args: Parameters<WindowTransport['inventoryClick']>) {
    return compatWindowTransport(this).inventoryClick(...args);
  },
  _dispatchRawWindowClick(this: MineflayerDriverHost, ...args: Parameters<WindowTransport['dispatchRawWindowClick']>) {
    return compatWindowTransport(this).dispatchRawWindowClick(...args);
  },
  moveInventoryStack(this: MineflayerDriverHost, ...args: Parameters<WindowTransport['moveInventoryStack']>) {
    return compatWindowTransport(this).moveInventoryStack(...args);
  },
};
