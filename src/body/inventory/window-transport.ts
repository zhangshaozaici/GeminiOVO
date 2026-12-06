import type { DriverSession, DriverSessionWindow, MineflayerDriverHost } from '../driver-types.js';
import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import { deriveOperationContext } from '../action-txn.js';
import { notSent, uncertain } from '../placement-verifier.js';
import { inferCraftingResultSlot } from '../v5/window-executor.js';
import { toUpdateSlotItem, type PlayerSlotEntry, type PlayerWindowOwner, type SlotPacketLike } from './player-slots.js';
import { planMinimalMoveClicks } from './window-clicks.js';
import { STORAGE_SLOTS_END, STORAGE_SLOTS_START, itemVariantKey, resolveMaxStackSize } from './capacity.js';
import type { ContainerMemoryRecord } from './container-memory.js';
import {
  asRecord,
  type EventSourceLike,
  type MineflayerBotLike,
  type OperationContextLike,
  type RawPacketSlotLike,
  type SlotItemLike,
  type UnknownRecord,
  type Vec3Like,
  type WindowLike,
} from '../protocol/types.js';
import {
  canWriteClientPacket,
  clientChannel,
  writeClientPacket,
} from '../protocol/protocol-adapter.js';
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

export interface WindowClickPin {
  window: WindowLike | null;
  isPlayer: boolean;
  windowId?: number;
  generation: number | null;
  blocked: boolean;
  sent: boolean;
  pendingOpen?: boolean;
  closed?: boolean;
  clientClosed?: boolean;
  armResult?: () => void;
  [key: string]: unknown;
}

export interface InventoryWindowScope {
  window: WindowLike;
  valid: () => boolean;
  owner: PlayerWindowOwner | null;
  player: boolean;
  top: number;
  op: WindowOpLike;
  s: DriverSession | null;
  generation: number;
  sent: boolean;
  slot: (i: number) => SlotItemLike | null;
  cursor: () => SlotItemLike | null;
  initialized: () => boolean;
  [key: string]: unknown;
}

interface MutationRecordLike {
  beginMutation?: (info: UnknownRecord) => unknown;
  confirmMutation?: (token: unknown) => void;
  rejectMutation?: (token: unknown, reason?: string) => void;
  markInput?: () => void;
}

interface WindowOpLike extends OperationContextLike {
  bot?: MineflayerBotLike;
  epoch?: number;
  signal?: AbortSignal;
  softYieldSignal?: AbortSignal;
  deadlineMs?: number;
  _mutated?: boolean;
  wait?: <T>(promise: Promise<T> | T) => Promise<T>;
  mutationRecord?: MutationRecordLike | null;
}

interface OpenedContainerInfo {
  block?: string | null;
  windowId?: number | null;
  epoch?: number;
  dimension?: string | null;
  generation?: number | null;
  pos?: Vec3Like;
  partnerPos?: Vec3Like | null;
  [key: string]: unknown;
}

function resolveWinState(s: DriverSession | Partial<DriverSessionWindow> | UnknownRecord | null | undefined): Partial<DriverSessionWindow> | null {
  if (!s || typeof s !== 'object') return null;
  if ('window' in s && s.window && typeof s.window === 'object') {
    return s.window as Partial<DriverSessionWindow>;
  }
  return s as Partial<DriverSessionWindow>;
}

function readPlayerCursor(s: DriverSession | Partial<DriverSessionWindow> | null | undefined): SlotItemLike | null {
  const winState = resolveWinState(s);
  if (!winState) return null;
  const raw: unknown = Reflect.get(winState, 'playerCursor');
  return raw && typeof raw === 'object' ? (raw as SlotItemLike) : null;
}

function writePlayerCursor(winState: Partial<DriverSessionWindow>, value: SlotItemLike | null): void {
  Reflect.set(winState, 'playerCursor', value);
}

export const sameStack = (a: SlotItemLike | null | undefined, b: SlotItemLike | null | undefined): boolean => {
  const left = a ?? null, right = b ?? null;
  return left == null || right == null ? left === right : left.count === right.count && itemVariantKey(left) === itemVariantKey(right);
};

export function decodeSlotStack(bot: MineflayerBotLike, wire: RawPacketSlotLike | null | undefined): SlotItemLike | null {
  if (!wire || wire.present === false || wire.itemId == null || !(typeof wire.itemCount === 'number' && wire.itemCount > 0)) return null;
  const registry = bot.registry;
  const regRec = asRecord(registry);
  if (regRec?.type === 'pc' && typeof regRec.supportFeature === 'function') {
    const item = toUpdateSlotItem(bot, wire);
    if (!item?.name) return null;
    const { name, count, nbt, enchants, durabilityUsed, customName, metadata, stackSize } = item;
    return {
      name, count, nbt,
      ...(Array.isArray(enchants) && enchants.length ? { enchants } : {}),
      ...(typeof durabilityUsed === 'number' && durabilityUsed > 0 ? { durabilityUsed } : {}),
      ...(customName != null ? { customName } : {}),
      ...(metadata ? { metadata } : {}),
      ...(stackSize ? { stackSize } : {}),
    };
  }
  const entry = registry?.items?.[wire.itemId];
  const name = typeof entry?.name === 'string' ? entry.name : null;
  return name && wire.itemCount > 0 ? { name, count: wire.itemCount, nbt: wire.nbtData ?? null } : null;
}

export function closeAbandonedPacketWindow(
  s: DriverSession | Partial<DriverSessionWindow> | UnknownRecord | null,
  bot: MineflayerBotLike | null | undefined,
  windowId: number | null | undefined,
): boolean {
  if (windowId == null || !canWriteClientPacket(bot)) return false;
  const winState = resolveWinState(s);
  const prev = winState ? (winState.closingWindowId ?? null) : null;
  if (winState) winState.closingWindowId = windowId;
  try {
    const written: unknown = writeClientPacket(bot, 'close_window', { windowId });
    return written !== false;
  } catch {
    return false;
  } finally {
    if (winState) winState.closingWindowId = prev;
  }
}

export function closeWindowSafely(
  s: DriverSession | Partial<DriverSessionWindow> | UnknownRecord | null,
  bot: MineflayerBotLike | null | undefined,
  win: WindowLike | null | undefined,
): boolean {
  if (!win) return true;
  if (bot?.currentWindow !== win) return false;
  if (typeof win.close !== 'function' && typeof bot?.closeWindow !== 'function') return false;
  const winState = resolveWinState(s);
  const prev = winState ? (winState.closingWindowId ?? null) : null;
  const prevTracker = winState ? (winState.closingWindowTracker ?? null) : null;
  const tracker = { sawWrite: false, failed: false };
  const client = clientChannel(bot);
  const currentWrite = typeof client?.write === 'function'
    ? (client.write as (this: unknown, type: string, data?: UnknownRecord, ...rest: unknown[]) => unknown)
    : null;
  const gatedWrite: unknown = winState ? Reflect.get(winState, 'gatedWrite') : null;
  const needsWriteSpy = Boolean(currentWrite && (!winState || currentWrite !== gatedWrite));
  const spyWrite = needsWriteSpy && currentWrite ? (type: string, data?: UnknownRecord, ...rest: unknown[]): unknown => {
    let out: unknown;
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
  if (spyWrite && client) client.write = spyWrite;
  try {
    const res: unknown = typeof win.close === 'function' ? win.close() : bot.closeWindow?.(win);
    Promise.resolve(res).catch(() => {});
    return res !== false && !tracker.failed;
  } catch { return false; }
  finally {
    if (spyWrite && client && currentWrite && client.write === spyWrite) client.write = currentWrite;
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
    s: DriverSession | null | undefined,
    opened: unknown = s?.lastOpenedContainer,
    win: WindowLike | null | undefined = s?.bot?.currentWindow,
    active: unknown = this.driver.ledger.current,
  ): ContainerMemoryRecord | null {
    const openedInfo = asRecord(opened) as OpenedContainerInfo | null;
    const owner = asRecord(active) as PlayerWindowOwner | null;
    if (!openedInfo || openedInfo.epoch !== this.driver.epoch) return null;
    if (!win || !owner || owner.window !== win || owner.generation !== this.driver.ledger.windowGeneration || !Array.isArray(owner.containerSlots)) return null;
    if (openedInfo.windowId != null && owner.id !== openedInfo.windowId) return null;
    if (openedInfo.generation != null && owner.generation != null && openedInfo.generation !== owner.generation) return null;
    const pos = openedInfo.pos;
    const containerType = (typeof openedInfo.block === 'string' ? openedInfo.block : null)
      ?? (pos ? this.driver.rawBlock?.(pos)?.name : null)
      ?? win.type
      ?? null;
    const rec = this.driver.containerMemory.recordSnapshot({
      epoch: this.driver.epoch,
      dimension: openedInfo.dimension ?? s?.bot?.game?.dimension ?? 'overworld',
      pos,
      partnerPos: openedInfo.partnerPos ?? null,
      title: win.title ?? null,
      containerType,
      slots: owner.containerSlots,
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

  captureSlotPacket(
    s: DriverSession,
    bot: MineflayerBotLike,
    p: SlotPacketLike,
    bulk: boolean,
    inventory: boolean,
    armor: boolean,
    crafting = false,
  ): void {
    const winState = s.window ?? s;
    const owner = this.driver.ledger.current, win = bot.currentWindow;
    const active = owner && win != null && owner.window === win && owner.generation === this.driver.ledger.windowGeneration ? owner : null;
    // Decode from the packet, never from the Mineflayer window prediction.
    const read = (i: RawPacketSlotLike | null | undefined) => decodeSlotStack(bot, i);
    const enrich = (slots: Map<number, PlayerSlotEntry>, seq: number) => {
      for (const [slot, row] of slots) {
        if (!row.name || row.seq !== seq) continue;
        const itemIdRaw = bot.registry?.itemsByName?.[row.name]?.id;
        const itemId = typeof itemIdRaw === 'number' ? itemIdRaw : undefined;
        const decoded = read({ present: true, itemId, itemCount: row.count, nbtData: row.nbt });
        if (decoded) slots.set(slot, { ...row, ...decoded, count: decoded.count ?? row.count });
      }
    };
    const regRec = asRecord(bot.registry);
    if (regRec?.type === 'pc' && typeof regRec.supportFeature === 'function') {
      if (inventory) enrich(this.driver.ledger.slots, this.driver.ledger.seq);
      if (armor) enrich(this.driver.ledger.armorSlots, this.driver.ledger.armorSeq);
    }
    let observed = inventory || crafting || armor;
    let containerUpdated = false;
    if (bulk) {
      const invStart = win?.inventoryStart ?? 0;
      if (active && win && p.windowId === active.id && !active.needsContents && Array.isArray(p.items) && p.items.length === win.slots.length) {
        active.containerSlots = p.items.slice(0, invStart).map(read);
        if (p.carriedItem !== undefined) active.cursor = read(p.carriedItem);
        else if (active.cursor === undefined) active.cursor = null;
        observed = true;
        containerUpdated = true;
      } else if (!win && p.windowId === 0) {
        if (p.carriedItem !== undefined) writePlayerCursor(winState, read(p.carriedItem));
        else if (Reflect.get(winState, 'playerCursor') === undefined) writePlayerCursor(winState, null);
        observed = true;
      }
    } else if (p.windowId === -1 && p.slot === -1) {
      if (active) active.cursor = read(p.item);
      else if (!win) writePlayerCursor(winState, read(p.item));
      observed = true;
    } else if (
      active &&
      win &&
      p.windowId === active.id &&
      active.containerSlots &&
      typeof p.slot === 'number' &&
      p.slot >= 0 &&
      p.slot < (win.inventoryStart ?? 0)
    ) {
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

  inventoryWindow(window: WindowLike | null | undefined, op: WindowOpLike): InventoryWindowScope {
    const { bot, epoch } = op, s = this.driver.session, ledger = this.driver.ledger;
    const win = window!;
    const player = Boolean(bot && win === bot.inventory);
    const owner = player ? null : ledger.current, generation = ledger.windowGeneration;
    const valid = () => this.driver.session === s && this.driver.epoch === epoch && ledger.windowGeneration === generation && (player
      ? !bot?.currentWindow : Boolean(owner && owner.window === win && ledger.current === owner && bot?.currentWindow === win));
    const top = player ? 0 : (win.inventoryStart ?? 0);
    const storageCount = STORAGE_SLOTS_END - STORAGE_SLOTS_START + 1;
    return {
      window: win, valid, owner, player, top, op, s, generation, sent: false,
      slot: (i: number) => player ? ledger.item(i) ?? null : i < top ? owner?.containerSlots?.[i] ?? null :
        i < top + storageCount ? ledger.item(STORAGE_SLOTS_START + i - top) ?? null : null,
      cursor: () => (player ? readPlayerCursor(s) : owner?.cursor) ?? null,
      initialized: () => player ? !ledger.inventoryStateStale : Boolean(owner?.containerSlots),
    };
  }

  async withPinnedWindowClick<T = unknown>(
    scope: InventoryWindowScope | UnknownRecord,
    fn: (pin: WindowClickPin) => T,
  ): Promise<Awaited<T>> {
    const sc = scope as InventoryWindowScope;
    const s = sc.s ?? this.driver.session, bot = sc.op?.bot ?? s?.bot;
    const winState = resolveWinState(s);
    const pin: WindowClickPin = {
      window: sc.window,
      isPlayer: Boolean(sc.player),
      windowId: sc.player ? 0 : sc.window.id,
      generation: sc.generation ?? this.driver.ledger.windowGeneration,
      blocked: false,
      sent: false,
    };
    const prev = winState ? (winState.activeWindowClick ?? null) : null;
    if (winState) winState.activeWindowClick = pin;
    const hadLastDigTime = Boolean(bot && Object.prototype.hasOwnProperty.call(bot, 'lastDigTime'));
    const prevLastDigTime = bot?.lastDigTime;
    if (bot && typeof prevLastDigTime === 'number' && Number.isFinite(prevLastDigTime) && (Date.now() - prevLastDigTime) < DIG_CLICK_TIMEOUT) {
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
        sc.sent = true;
        if (sc.op) sc.op._mutated = true;
      }
      if (winState && winState.activeWindowClick === pin) winState.activeWindowClick = prev;
    }
  }

  async withDynamicWindowClick<T = unknown>(
    { allowedType = null }: { allowedType?: RegExp | null; [key: string]: unknown } = {},
    op: WindowOpLike,
    fn: (pin: WindowClickPin) => T,
  ): Promise<Awaited<T>> {
    const bot = op.bot!;
    if (bot.currentWindow) {
      if (allowedType && !allowedType.test(String(bot.currentWindow.type ?? ''))) {
        throw notSent(error(E.BODY_BUSY, 'Unexpected window already open.'));
      }
      return this.withPinnedWindowClick(this.inventoryWindow(bot.currentWindow, op), fn);
    }
    const s = this.driver.session;
    const winState = resolveWinState(s);
    const pin: WindowClickPin = {
      window: null,
      isPlayer: false,
      windowId: undefined,
      generation: null,
      pendingOpen: true,
      blocked: false,
      closed: false,
      clientClosed: false,
      sent: false,
    };
    const onWinOpen = (rawWin: unknown) => {
      const win = asRecord(rawWin) as WindowLike | null;
      if (!pin.blocked && !pin.window && win && (!allowedType || allowedType.test(String(win.type ?? '')))) {
        if (win === bot.currentWindow) this.driver.ledger.bindWindow(win);
        pin.window = win;
        pin.windowId = win.id;
        pin.generation = this.driver.ledger.windowGeneration;
        pin.pendingOpen = false;
      } else {
        pin.blocked = true;
      }
    };
    const onWinClose = (rawWin: unknown) => {
      if (pin.window && rawWin === pin.window) {
        pin.closed = true;
        if (!pin.clientClosed) pin.blocked = true;
      }
    };
    const prev = winState ? (winState.activeWindowClick ?? null) : null;
    if (winState) winState.activeWindowClick = pin;
    if (typeof bot.on === 'function') {
      bot.on('windowOpen', onWinOpen);
      bot.on('windowClose', onWinClose);
    }
    try {
      return await fn(pin);
    } finally {
      const off = (ev: string, handler: (...args: unknown[]) => void) => {
        if (typeof bot.off === 'function') bot.off(ev, handler);
        else bot.removeListener?.(ev, handler);
      };
      off('windowOpen', onWinOpen);
      off('windowClose', onWinClose);
      if (pin.sent) op._mutated = true;
      if (winState && winState.activeWindowClick === pin) winState.activeWindowClick = prev;
    }
  }

  inventoryWaitMs(op: WindowOpLike, maximum = 1100): number {
    return Math.max(0, Math.min(maximum, (op.deadlineMs ?? Infinity) - performance.now()));
  }

  async syncWindowOnce(
    window: WindowLike | null | undefined,
    scope: WindowOpLike | UnknownRecord,
    timeoutMs = 1500,
  ): Promise<{ timedOut: boolean; failed?: boolean }> {
    const bot = scope.bot as MineflayerBotLike | undefined;
    const guard = scope.guard as (() => void) | undefined;
    const signal = scope.signal as AbortSignal | undefined;
    const syncWindowFn = typeof bot?._syncWindow === 'function'
      ? (bot._syncWindow as (win: WindowLike | null | undefined) => unknown)
      : null;
    if (!bot || !syncWindowFn || timeoutMs <= 0) return { timedOut: false };
    const s = this.driver.session;
    const winState = resolveWinState(s);
    const isPlayer = Boolean(bot.inventory && window === bot.inventory);
    const syncPin: UnknownRecord = {
      window,
      isPlayer,
      windowId: isPlayer ? (window?.id ?? 0) : window?.id,
      generation: this.driver.ledger.windowGeneration,
    };
    const prevSync = winState ? (winState.activeSyncWindow ?? null) : null;
    if (winState) winState.activeSyncWindow = syncPin;
    const owned: Array<[string, (...args: unknown[]) => void]> = [];
    const prev = new Map<string, PropertyDescriptor | undefined>();
    let depth = 0;
    for (const m of ['once', 'on', 'addListener'] as const) {
      const origRaw = bot[m];
      if (typeof origRaw !== 'function') continue;
      prev.set(m, Object.getOwnPropertyDescriptor(bot, m));
      const orig = origRaw as (this: unknown, ev: string, fn: (...args: unknown[]) => void, ...rest: unknown[]) => unknown;
      bot[m] = function (this: unknown, ev: string, fn: (...args: unknown[]) => void, ...rest: unknown[]) {
        if (depth === 0 && typeof fn === 'function') owned.push([ev, fn]);
        depth++;
        try { return orig.call(this, ev, fn, ...rest); }
        finally { depth--; }
      };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false, syncSettled = false, failed = false;
    let sync: Promise<unknown>;
    try { sync = Promise.resolve(syncWindowFn.call(bot, window)); }
    catch (err) { sync = Promise.reject(err); }
    finally {
      for (const [m, desc] of prev) {
        if (desc) Object.defineProperty(bot, m, desc);
        else delete bot[m];
      }
    }
    sync.then(() => { syncSettled = true; }, () => { syncSettled = true; });
    try {
      const race = Promise.race([
        sync,
        new Promise<void>(resolve => { timer = setTimeout(() => { timedOut = true; resolve(); }, timeoutMs); }),
      ]);
      await (signal ? abortable(race, signal) : race);
    } catch (err) {
      if (signal?.aborted) throw err;
      failed = true;
      /* Only inbound packets can supply missing evidence. */
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (winState && winState.activeSyncWindow === syncPin) winState.activeSyncWindow = prevSync;
      const remove = bot.removeListener ?? bot.off;
      if (!syncSettled && typeof remove === 'function') {
        for (const [ev, fn] of owned) remove.call(bot, ev, fn);
      }
      sync.catch(() => {});
    }
    guard?.();
    return failed ? { timedOut, failed: true } : { timedOut };
  }

  async syncEvidence(window: WindowLike | null | undefined, op: WindowOpLike, timeoutMs = 1500): Promise<void> {
    await this.syncWindowOnce(window, op, timeoutMs);
  }

  async syncPlayerInventory(op: WindowOpLike, ready: (() => boolean) | null = null, timeoutMs = 1500): Promise<void> {
    const bot = op.bot;
    if (!bot || typeof bot._syncWindow !== 'function') return;
    const deadline = Date.now() + timeoutMs;
    const isReady = () => !bot.inventory?.selectedItem && (!ready || ready());
    const events: Array<[EventSourceLike, string]> = [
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

  closeAbandonedPacketWindow(s: DriverSession | null, bot: MineflayerBotLike | null | undefined, windowId: number): boolean {
    return closeAbandonedPacketWindow(s, bot, windowId);
  }

  closeWindowSafely(s: DriverSession | null, bot: MineflayerBotLike | null | undefined, win: WindowLike | null | undefined): boolean {
    return closeWindowSafely(s, bot, win);
  }

  _waitForCondition(op: WindowOpLike, checkFn: () => boolean, timeoutMs: number, events: ReadonlyArray<readonly [unknown, string]>): Promise<boolean> {
    const waitOp = {
      guard: op.guard ?? (() => {}),
      signal: op.signal ?? new AbortController().signal,
    };
    return typeof this.driver.waitForCondition === 'function'
      ? this.driver.waitForCondition(waitOp, checkFn, timeoutMs, events)
      : waitForDriverCondition(waitOp, checkFn, timeoutMs, events);
  }

  async inventoryEvidence(scope: InventoryWindowScope, checkFn: () => boolean): Promise<boolean> {
    const { op, window, valid } = scope;
    if (valid() && checkFn()) return true;
    if (valid()) await this.syncEvidence(window, op, this.inventoryWaitMs(op, 700));
    return this._waitForCondition(op, () => !valid() || checkFn(), this.inventoryWaitMs(op, 400), [[this.driver, 'inventoryReceipt'],
      [op.bot, 'windowOpen'], [op.bot, 'windowClose']]).then(() => valid() && checkFn());
  }

  async inventoryReady(scope: InventoryWindowScope): Promise<boolean> {
    const ready = () => scope.initialized() && (scope.cursor() ?? null) === null && !scope.window.selectedItem;
    return this.inventoryEvidence(scope, ready);
  }

  async _pinAndSendWindowClick(
    scope: InventoryWindowScope,
    index: number,
    button: number,
    mode: number,
    onDispatch: (() => void) | null = null,
    onAccepted: (() => void) | null = null,
  ): Promise<void> {
    const { op } = scope;
    op.guard?.();
    await this.withPinnedWindowClick(scope, async (pin) => {
      const declined = (message: string) => pin.sent || scope.sent ? uncertain(null, message) : notSent(error(E.BODY_BUSY, message));
      const dispatchCtx = Object.assign(deriveOperationContext(op), {
        guard: op.guard ?? (() => {}),
      });
      const sent: unknown = dispatchInput(dispatchCtx, () => {
        onDispatch?.();
        return op.bot?.clickWindow?.(index, button, mode);
      });
      if (sent === false) throw declined('Inventory click was declined.');
      if (!pin.blocked || pin.sent) onAccepted?.();
      op._mutated = true;
      try {
        if (pin.blocked) this.driver.track(sent);
        else await op.wait?.(sent);
      } finally {
        if (pin.blocked) throw declined('Inventory window changed during the click.');
      }
    });
    scope.sent = true;
    op.guard?.();
  }

  async inventoryClick(
    scope: InventoryWindowScope,
    index: number,
    button: number,
    mode: number,
    after: SlotItemLike | null,
    cursor: SlotItemLike | null,
    onDispatch: (() => void) | null = null,
  ): Promise<void> {
    const { op, window, s, valid } = scope;
    op.guard?.();
    if (!valid() || this.inventoryWaitMs(op) <= 0) throw notSent(error(E.BODY_BUSY, 'Inventory window changed before the click.'));
    if (index !== -999 && !sameStack(scope.slot(index), window.slots?.[index] ?? null) ||
       !sameStack(scope.cursor(), window.selectedItem ?? null))
      throw notSent(error(E.BODY_BUSY, 'Inventory prediction disagrees with the current receipt.'));
    const at = s?.slotReceipt ?? 0;
    let mutation: unknown;
    await this._pinAndSendWindowClick(scope, index, button, mode, onDispatch, () => {
      mutation = op.mutationRecord?.beginMutation?.({ kind: 'window_click', slot: index });
    });
    if (!await this.inventoryEvidence(scope, () => (s?.slotReceipt ?? 0) > at && sameStack(scope.cursor(), cursor) &&
        (index === -999 || sameStack(scope.slot(index), after))))
      throw uncertain(null, 'Inventory click did not receive the expected slot and cursor state.');
    if (mutation) op.mutationRecord?.confirmMutation?.(mutation);
  }

  async dispatchRawWindowClick(
    scope: InventoryWindowScope,
    index: number,
    button: number,
    mode: number,
    onAccepted: (() => void) | null = null,
  ): Promise<void> {
    return this._pinAndSendWindowClick(scope, index, button, mode, null, onAccepted);
  }

  async moveInventoryStack(
    scope: InventoryWindowScope,
    from: number,
    to: number,
    count: number,
    source: SlotItemLike & { count: number },
    target: SlotItemLike | null | undefined,
  ): Promise<void> {
    const { op, window, valid } = scope;
    const bot = op.bot!;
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
    const beforeProps = new Map<number, number>(scope.owner?.properties ?? []);
    const sourceKey = itemVariantKey(source);
    let evidenceArmed = false, sawFullDestIncrease = false, sawFuelIgnition = false;
    const onEvidenceSlot = () => {
      if (!evidenceArmed || sawFullDestIncrease) return;
      const curTo = scope.slot(to);
      if (curTo && (curTo.count ?? 0) >= beforeTo + count && itemVariantKey(curTo) === sourceKey) sawFullDestIncrease = true;
    };
    const onEvidenceProp = (rawEv: unknown) => {
      const ev = asRecord(rawEv);
      if (!evidenceArmed || sawFuelIgnition || to !== 1) return;
      if (ev?.epoch !== this.driver.epoch || ev?.windowId !== window.id) return;
      const prevBurn = beforeProps.get(0) ?? 0;
      const prop = typeof ev.property === 'number' ? ev.property : -1;
      const val = typeof ev.value === 'number' ? ev.value : 0;
      if ((prop === 0 && val > prevBurn) || (prevBurn === 0 && prop === 1 && val > 0)) {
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
    let mutation: unknown;
    const click = (index: number, button: number, mode: number) => this.dispatchRawWindowClick(scope, index, button, mode, () => {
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
        const waitEvents: Array<[unknown, string]> = [[this.driver, 'inventoryReceipt'], ...(isProcessingDest ? [[this.driver, 'windowProperty'] as [unknown, string]] : []), [op.bot, 'windowOpen'], [op.bot, 'windowClose']];
        const verifyAbort = new AbortController();
        const verifySignal = AbortSignal.any(op.signal ? [op.signal, verifyAbort.signal] : [verifyAbort.signal]);
        const verifyOp = deriveOperationContext(op, {
          signal: verifySignal,
          wait: <T>(p: Promise<T> | T) => abortable(this.driver.track(p), verifySignal),
          guard: () => { op.guard?.(); check(verifySignal); },
        });
        const syncPromise = typeof bot._syncWindow === 'function'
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

    const cursorCleanAtEnd = valid() && (scope.cursor() ?? null) === null && (window.selectedItem ?? null) === null;
    const cursorKnownEmpty = cursorCleanAtEnd;
    let cursorRecovered = false;
    if (!cursorCleanAtEnd && valid()) {
      const heldCursor = scope.cursor() ?? window.selectedItem;
      const resSlot = inferCraftingResultSlot(window, scope.player);
      const isShulkerWin = /shulker/i.test(String(window?.type ?? ''));
      const heldIsShulker = Boolean(heldCursor?.name && (heldCursor.name === 'shulker_box' || String(heldCursor.name).endsWith('_shulker_box')));
      const invStart = scope.player ? STORAGE_SLOTS_START : (typeof window.inventoryStart === 'number' && Number.isInteger(window.inventoryStart) ? window.inventoryStart : Math.max(0, totalSlots - 36));
      const invEnd = scope.player ? Math.min(totalSlots, STORAGE_SLOTS_END + 1) : totalSlots;
      const isWritableRecoverySlot = (idx: number) => {
        if (idx < 0 || idx >= totalSlots || idx === resSlot) return false;
        if (scope.player) return idx >= STORAGE_SLOTS_START && idx <= STORAGE_SLOTS_END;
        if (isShulkerWin && heldIsShulker && idx < invStart) return false;
        return true;
      };
      const canStackSlot = (idx: number) => {
        if (!isWritableRecoverySlot(idx)) return false;
        const cur = scope.slot(idx) ?? window.slots?.[idx] ?? null;
        if (!cur) return true;
        return Boolean(heldCursor && itemVariantKey(cur) === itemVariantKey(heldCursor) &&
          (cur.count ?? 0) + (heldCursor.count ?? 1) <= resolveMaxStackSize(cur, this.driver.data));
      };
      let recSlot: number | null = canStackSlot(from) ? from : null;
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
            const recSignal = AbortSignal.any(op.signal ? [op.signal, recAbort.signal] : [recAbort.signal]);
            const recOp = deriveOperationContext(op, {
              signal: recSignal,
              wait: <T>(p: Promise<T> | T) => abortable(this.driver.track(p), recSignal),
              guard: () => { op.guard?.(); check(recSignal); },
            });
            const recSync = typeof bot._syncWindow === 'function'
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
          op.guard?.();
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
    err.details = { ...(asRecord(err.details) ?? {}), reason, cursorRecovered, cursorKnownEmpty };
    throw err;
  }
}

// Thin compatibility shim for standalone unit tests that spread windowTransportMethods onto mock hosts.
function compatWindowTransport(host: MineflayerDriverHost): WindowTransport {
  const ctrl = new WindowTransport(host);
  for (const k of [
    'withPinnedWindowClick',
    'inventoryWaitMs',
    'inventoryEvidence',
    'inventoryReady',
    'syncWindowOnce',
    'syncEvidence',
    'syncPlayerInventory',
  ] as const) {
    const fn: unknown = Reflect.get(host, k);
    if (typeof fn === 'function' && fn !== Reflect.get(windowTransportMethods, k)) {
      Reflect.set(ctrl, k, fn.bind(host));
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
