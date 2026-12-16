import { itemVariantKey } from './capacity.js';
import type { WindowPolicyDriverLike } from '../v5/window-policy-guard.js';
import type { SlotDiffEntry, SlotPacketLike } from './player-slots.js';
import type { RawPacketSlotLike, SlotItemLike, WindowLike } from '../protocol/types.js';

export function windowTransferIdentity(driver: WindowPolicyDriverLike, win: WindowLike | null | undefined) {
  const opened = driver.session?.lastOpenedContainer;
  if (!win || win !== driver.session?.bot?.currentWindow || !opened?.pos ||
      opened.epoch !== driver.epoch || opened.windowId !== win.id ||
      opened.generation == null || opened.generation !== driver.ledger?.windowGeneration) return null;
  const { x, y, z } = opened.pos;
  return {
    epoch: driver.epoch, generation: opened.generation, windowId: win.id,
    pos: { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) },
    dimension: opened.dimension ?? driver.session?.bot?.game?.dimension ?? 'overworld',
  };
}

export function buildContainerReceiptEvidence(
  driver: WindowPolicyDriverLike, win: WindowLike | null | undefined, changedSlots: SlotDiffEntry[] | null | undefined,
) {
  const identity = windowTransferIdentity(driver, win);
  if (!win || !identity || !changedSlots?.length) return null;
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
  const { dimension, pos } = identity;
  return {
    containerKey: dimension + '|' + [pos.x, pos.y, pos.z].join(','),
    containerPos: pos, dimension, containerDelta: deltaByItem,
  };
}

/** Internal, per-dispatch projection. It never contains a bot, window, or inventory snapshot. */
export interface WindowTransferEvidence {
  epoch: number;
  generation: number;
  windowId: number;
  dimension: string;
  pos: { x: number; y: number; z: number };
  item: string;
  from: number;
  to: number | null;
  deposit: boolean;
  expectedCount: number;
  received: { seq: number; removed: number; added: number } | null;
}

interface Watch {
  evidence: WindowTransferEvidence;
  variant: string;
  before: Map<number, number>;
  changes: Map<number, number>;
  cursorEmpty: boolean;
}

// Only the original window can advance its observation. The operation retains
// just the projection after close, even if the server reuses the numerical id.
const watches = new WeakMap<WindowLike, Watch>();

export function endWindowTransfer(win: WindowLike): void {
  watches.delete(win);
}

export function watchWindowTransfer(
  win: WindowLike,
  evidence: WindowTransferEvidence,
  source: SlotItemLike,
  destinations: Iterable<number>,
  beforeSlots: ReadonlyMap<number, SlotItemLike>,
): void {
  const variant = itemVariantKey(source);
  if (!variant) return;
  const before = new Map([[evidence.from, source.count ?? 0]]);
  for (const slot of destinations) {
    const entry = beforeSlots.get(slot);
    if (!entry || itemVariantKey(entry) === variant) before.set(slot, entry?.count ?? 0);
  }
  watches.set(win, { evidence, variant, before, changes: new Map(), cursorEmpty: true });
}

/** Called only from the inbound set_slot/window_items path, never from a read or client prediction. */
export function observeWindowTransferPacket(
  win: WindowLike, epoch: number, generation: number, seq: number,
  packet: SlotPacketLike, bulk: boolean,
  decode: (raw: RawPacketSlotLike | null | undefined) => SlotItemLike | null,
): void {
  const watch = watches.get(win);
  if (!watch) return;
  const { evidence, before, changes, variant } = watch;
  if (epoch !== evidence.epoch || generation !== evidence.generation) return;
  const update = (slot: number, raw: RawPacketSlotLike | null | undefined) => {
    const initial = before.get(slot);
    if (initial === undefined || raw === undefined) return;
    const stack = decode(raw);
    if ((stack && itemVariantKey(stack) !== variant) || (!stack && raw && raw.present !== false && raw.itemId !== -1)) {
      watches.delete(win);
      return;
    }
    changes.set(slot, (stack?.count ?? 0) - initial);
  };
  if (!bulk && packet.windowId === -1 && packet.slot === -1) {
    watch.cursorEmpty = packet.item === null || packet.item?.present === false || packet.item?.itemId === -1;
  } else if (packet.windowId !== evidence.windowId) {
    return;
  } else if (bulk) {
    if (!packet.items || packet.items.length !== win.slots.length) return;
    for (const slot of before.keys()) update(slot, packet.items[slot]);
    if (packet.carriedItem !== undefined) {
      watch.cursorEmpty = packet.carriedItem === null || packet.carriedItem.present === false || packet.carriedItem.itemId === -1;
    }
  } else if (typeof packet.slot === 'number' && before.has(packet.slot)) {
    update(packet.slot, packet.item);
  } else return;

  if (!watches.has(win) || !watch.cursorEmpty) return;
  const removed = -(changes.get(evidence.from) ?? 0);
  let added = 0;
  for (const [slot, delta] of changes) if (slot !== evidence.from) added += delta;
  if (removed <= 0 || removed !== added || removed > evidence.expectedCount) return;
  if (removed > (evidence.received?.removed ?? 0)) evidence.received = { seq, removed, added };
  if (removed === evidence.expectedCount) watches.delete(win);
}
