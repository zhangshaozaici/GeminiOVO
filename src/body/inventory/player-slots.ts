import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { readEntityMetadata1201 } from '../../contracts/index.js';
import {
  asRecord,
  type EnchantEntryLike,
  type EntityLike,
  type MineflayerBotLike,
  type MinecraftDataLike,
  type RawPacketSlotLike,
  type SlotItemLike,
  type UnknownRecord,
  type WindowLike,
} from '../protocol/types.js';

interface PrismarineItemConstructor {
  fromNotch(packetItem: RawPacketSlotLike): SlotItemLike | null;
}

type PrismarineItemFactory = (registry: MinecraftDataLike) => PrismarineItemConstructor;

const require = createRequire(import.meta.url);
const prismarineItem = require('prismarine-item') as PrismarineItemFactory;
const itemClassCache = new WeakMap<object, PrismarineItemConstructor>();

export interface PlayerSlotEntry extends SlotItemLike {
  state?: 'known' | 'present_unknown';
  count: number;
  seq?: number;
}

export interface PlayerWindowOwner {
  id: number;
  generation: number;
  needsContents: boolean;
  properties: Map<number, number>;
  window?: WindowLike;
  containerSlots?: Array<SlotItemLike | null>;
  cursor?: SlotItemLike | null;
}

export interface HeldToolSnapshot {
  slot: number | null;
  quickBarSlot: number | null;
  slotRev: number;
  inventorySeq: number;
  source: 'ledger' | 'bot' | 'empty';
  present: boolean;
  state: string;
  itemId: number | null;
  type: number | null;
  name: string | null;
  count: number;
  damage: number | null;
  nbt: unknown;
  enchants: Array<{ name: string; lvl: number }>;
  staleBotMismatch: boolean;
}

export interface SlotDiffEntry {
  slot: number;
  before: SlotItemLike | null;
  after: SlotItemLike | null;
  countDelta: number;
  damageDelta: number | null;
  transformed: boolean;
}

export interface PlayerSlotsLedgerLike {
  item?: (slot: number) => PlayerSlotEntry | SlotItemLike | null | undefined;
  slotRevision?: (slot: number) => number;
  hydrated?: boolean;
  seq?: number;
  armorSeq?: number;
  slotRevisions?: Map<number, number>;
}

export interface SlotPacketLike {
  windowId?: number;
  slot?: number;
  item?: RawPacketSlotLike | null;
  items?: Array<RawPacketSlotLike | null | undefined>;
  carriedItem?: RawPacketSlotLike | null;
  [key: string]: unknown;
}

export const equipmentSlots: Record<string, number> = { head: 5, torso: 6, legs: 7, feet: 8, 'off-hand': 45 };

export const handSlot = (bot: MineflayerBotLike | null | undefined): number | null => {
  const slot = bot?.quickBarSlot == null ? bot?.heldItem?.slot : 36 + bot.quickBarSlot;
  return typeof slot === 'number' && Number.isInteger(slot) && slot >= 36 && slot <= 44 ? slot : null;
};

export function readAuthoritativeItems(
  ledger: { item: (slot: number) => { name?: string | null } | null | undefined },
  bot: MineflayerBotLike | null | undefined,
  start = 9,
  end = 46,
): SlotItemLike[] {
  const slots = bot?.inventory?.slots;
  if (!Array.isArray(slots)) return [];
  return slots
    .slice(start, end)
    .filter((i): i is SlotItemLike => Boolean(i && typeof i.slot === 'number' && typeof i.name === 'string' && ledger.item(i.slot)?.name === i.name));
}

export const safeDroppedItem = (
  bot: MineflayerBotLike | null | undefined,
  e: EntityLike | UnknownRecord | null | undefined,
): SlotItemLike | null => {
  const regRec = asRecord(bot?.registry);
  const supportFeature = regRec?.supportFeature;
  const ix = typeof supportFeature === 'function' ? (supportFeature as (name: string) => unknown).call(bot?.registry, 'metadataIxOfItem') : null;
  if (typeof ix !== 'number') return null;
  const getDroppedItem = e && typeof e === 'object' ? (e as UnknownRecord).getDroppedItem : undefined;
  return readEntityMetadata1201(e, ix) && typeof getDroppedItem === 'function'
    ? ((getDroppedItem as () => SlotItemLike | null | undefined).call(e) ?? null)
    : null;
};

export function playerWindowSlot(slot: number, inventoryStart = 9, external = false): number | null {
  return external ? (slot >= 9 && slot <= 44 ? inventoryStart + slot - 9 : null) : slot;
}

export function mapPlayerSetSlot(slot: unknown): number | null {
  if (typeof slot !== 'number' || !Number.isInteger(slot)) return null;
  if (slot >= 0 && slot <= 8) return slot + 36;
  if (slot >= 9 && slot <= 35) return slot;
  if (slot >= 36 && slot <= 39) return 44 - slot;
  if (slot === 40) return 45;
  return null;
}

export function extractItemDamage(nbt: unknown): number | null {
  const rec = asRecord(nbt);
  if (!rec) return null;
  const val = asRecord(rec.value);
  const dmgCompound = asRecord(val?.Damage);
  const raw =
    dmgCompound?.value ??
    (typeof val?.Damage === 'number' ? val.Damage : undefined) ??
    rec.Damage ??
    rec.damage;
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
}

export function extractItemEnchants(
  nbt: unknown,
  fallback: readonly EnchantEntryLike[] | null | undefined = null,
): Array<{ name: string; lvl: number }> {
  const rec = asRecord(nbt);
  const val = asRecord(rec?.value);
  const enchListVal = asRecord(asRecord(val?.Enchantments)?.value)?.value;
  const storedListVal = asRecord(asRecord(val?.StoredEnchantments)?.value)?.value;
  const rawList =
    enchListVal ??
    storedListVal ??
    rec?.Enchantments ??
    rec?.StoredEnchantments ??
    null;
  let source: unknown[] | null = Array.isArray(rawList) ? rawList : null;
  if (!source && Array.isArray(fallback)) source = fallback;
  if (!source || source.length === 0) return [];
  const out: Array<{ name: string; lvl: number }> = [];
  for (const entry of source) {
    const entryRec = asRecord(entry);
    if (!entryRec) continue;
    const rawName = asRecord(entryRec.id)?.value ?? entryRec.id ?? asRecord(entryRec.name)?.value ?? entryRec.name ?? null;
    if (typeof rawName !== 'string' || !rawName) continue;
    const name = rawName.replace(/^minecraft:/, '');
    const rawLvl = asRecord(entryRec.lvl)?.value ?? entryRec.lvl ?? entryRec.level ?? 1;
    const lvl = typeof rawLvl === 'number' && Number.isInteger(rawLvl) ? rawLvl : 1;
    out.push({ name, lvl });
  }
  out.sort((a, b) => a.name.localeCompare(b.name) || a.lvl - b.lvl);
  return out;
}

/**
 * Captures the authoritative held-tool slot identity and revision snapshot,
 * preferring PlayerSlots over stale `bot.heldItem` metadata after tool breaks.
 */
export function heldToolSnapshot(
  bot: MineflayerBotLike | null | undefined,
  ledger: PlayerSlotsLedgerLike | null | undefined = null,
  { hand = 0, slot = null }: { hand?: number | string; slot?: number | null } = {},
): HeldToolSnapshot {
  const offHand = hand === 1 || hand === 'offhand' || hand === 'off-hand';
  const targetSlot = slot != null ? slot : (offHand ? 45 : handSlot(bot));
  const quickBarSlot = typeof bot?.quickBarSlot === 'number' && Number.isInteger(bot.quickBarSlot)
    ? bot.quickBarSlot
    : (targetSlot != null && targetSlot >= 36 && targetSlot <= 44 ? targetSlot - 36 : null);

  const botItem: SlotItemLike | null = targetSlot === 45
    ? (bot?.inventory?.slots?.[45] ?? null)
    : (bot?.heldItem ?? (targetSlot != null ? (bot?.inventory?.slots?.[targetSlot] ?? null) : null));

  const slotRev = (ledger && targetSlot != null && typeof ledger.slotRevision === 'function')
    ? ledger.slotRevision(targetSlot)
    : 0;
  const inventorySeq = ledger?.seq ?? 0;
  const ledgerActive = Boolean(
    ledger &&
    typeof ledger.item === 'function' &&
    (ledger.hydrated || inventorySeq > 0 || (ledger.armorSeq ?? 0) > 0 || (ledger.slotRevisions?.size ?? 0) > 0)
  );
  const ledgerItem: SlotItemLike | null = (ledger && targetSlot != null && typeof ledger.item === 'function')
    ? (ledger.item(targetSlot) ?? null)
    : null;

  let staleBotMismatch = false;
  if (ledgerActive && targetSlot != null) {
    if (!ledgerItem && botItem) {
      staleBotMismatch = true;
    } else if (ledgerItem && !botItem) {
      staleBotMismatch = true;
    } else if (ledgerItem && botItem) {
      const botName = botItem.name ?? null;
      const botType = botItem.type ?? botItem.itemId ?? null;
      const botDmg = extractItemDamage(botItem.nbt) ?? (typeof botItem.durabilityUsed === 'number' && Number.isInteger(botItem.durabilityUsed) ? botItem.durabilityUsed : null);
      if (
        botName !== (ledgerItem.name ?? null) ||
        (botType != null && ledgerItem.itemId != null && botType !== ledgerItem.itemId) ||
        (ledgerItem.damage != null && botDmg !== ledgerItem.damage)
      ) {
        staleBotMismatch = true;
      }
    }
  }

  const effective = ledgerActive ? ledgerItem : botItem;
  const present = Boolean(effective && (effective.count == null || effective.count > 0));
  const nbt = present && effective?.nbt ? structuredClone(effective.nbt) : null;
  const enchants = present
    ? extractItemEnchants(nbt, !staleBotMismatch ? botItem?.enchants : null)
    : [];
  const itemId = present && effective ? (effective.itemId ?? effective.type ?? null) : null;
  const effectiveState = effective && typeof effective.state === 'string' ? effective.state : null;

  return {
    slot: targetSlot,
    quickBarSlot,
    slotRev,
    inventorySeq,
    source: ledgerActive ? (present ? 'ledger' : 'empty') : (present ? 'bot' : 'empty'),
    present,
    state: present && effective ? (effectiveState ?? (effective.name ? 'known' : 'present_unknown')) : 'empty',
    itemId,
    type: itemId,
    name: present && effective ? (effective.name ?? null) : null,
    count: present && effective ? (effective.count ?? 1) : 0,
    damage: present && effective
      ? (effective.damage ?? extractItemDamage(nbt) ?? (typeof effective.durabilityUsed === 'number' && Number.isInteger(effective.durabilityUsed) ? effective.durabilityUsed : null))
      : null,
    nbt,
    enchants,
    staleBotMismatch,
  };
}

/**
 * Checks whether two held-tool snapshots represent a compatible tool across a
 * single active dig (same slot, presence, item identity, and enchantments).
 */
export function isCompatibleHeldTool(
  beforeSnap: HeldToolSnapshot | null | undefined,
  afterSnap: HeldToolSnapshot | null | undefined,
): boolean {
  if (!beforeSnap || !afterSnap) return false;
  if (beforeSnap.slot !== afterSnap.slot) return false;
  if (Boolean(beforeSnap.present) !== Boolean(afterSnap.present)) return false;
  if (!beforeSnap.present && !afterSnap.present) return true;
  if ((beforeSnap.name ?? null) !== (afterSnap.name ?? null)) return false;
  if (beforeSnap.itemId != null && afterSnap.itemId != null && beforeSnap.itemId !== afterSnap.itemId) return false;
  return isDeepStrictEqual(beforeSnap.enchants ?? [], afterSnap.enchants ?? []);
}

type SlotSource =
  | Map<number, SlotItemLike | null | undefined>
  | Array<SlotItemLike | null | undefined>
  | Record<string | number, SlotItemLike | null | undefined>
  | null
  | undefined;

function normalizeSlotMap(source: SlotSource): Map<number, SlotItemLike> {
  if (!source) return new Map();
  if (source instanceof Map) {
    const out = new Map<number, SlotItemLike>();
    for (const [k, v] of source) {
      if (v != null) out.set(k, v);
    }
    return out;
  }
  if (Array.isArray(source)) {
    const out = new Map<number, SlotItemLike>();
    for (let i = 0; i < source.length; i++) {
      const entry = source[i];
      if (entry != null) out.set(i, entry);
    }
    return out;
  }
  const out = new Map<number, SlotItemLike>();
  for (const [k, v] of Object.entries(source)) {
    if (v != null) out.set(Number(k), v);
  }
  return out;
}

function sameEntry(a: SlotItemLike | null | undefined, b: SlotItemLike | null | undefined): boolean {
  if (!a || !b) return a === b;
  return (
    (a.state ?? 'known') === (b.state ?? 'known') &&
    (a.name ?? null) === (b.name ?? null) &&
    (a.itemId ?? null) === (b.itemId ?? null) &&
    a.count === b.count &&
    (a.damage ?? null) === (b.damage ?? null) &&
    isDeepStrictEqual(a.nbt ?? null, b.nbt ?? null)
  );
}

export function diffSlotSnapshots(beforeSource: SlotSource, afterSource: SlotSource): SlotDiffEntry[] {
  const beforeMap = normalizeSlotMap(beforeSource);
  const afterMap = normalizeSlotMap(afterSource);
  const keys = [...new Set([...beforeMap.keys(), ...afterMap.keys()])].sort((a, b) => a - b);
  const diffs: SlotDiffEntry[] = [];
  for (const slot of keys) {
    const before = beforeMap.get(slot) ?? null;
    const after = afterMap.get(slot) ?? null;
    if (sameEntry(before, after)) continue;
    const beforeIdentity = before ? (before.name ?? `unknown#${before.itemId}`) : null;
    const afterIdentity = after ? (after.name ?? `unknown#${after.itemId}`) : null;
    const damageDelta =
      beforeIdentity === afterIdentity && (before?.damage != null || after?.damage != null)
        ? (after?.damage ?? 0) - (before?.damage ?? 0)
        : null;
    diffs.push({
      slot,
      before: before ? structuredClone(before) : null,
      after: after ? structuredClone(after) : null,
      countDelta: (after?.count ?? 0) - (before?.count ?? 0),
      damageDelta,
      transformed: beforeIdentity !== afterIdentity,
    });
  }
  return diffs;
}

export function toUpdateSlotItem(
  bot: MineflayerBotLike | null | undefined,
  packetItem: RawPacketSlotLike | null | undefined,
): SlotItemLike | null {
  if (
    !packetItem ||
    packetItem.present === false ||
    packetItem.itemId === -1 ||
    (packetItem.itemCount != null && packetItem.itemCount <= 0)
  ) {
    return null;
  }
  const registry = bot?.registry;
  const regRec = asRecord(registry);
  if (registry && typeof regRec?.supportFeature === 'function') {
    let Item = itemClassCache.get(registry);
    if (!Item) {
      Item = prismarineItem(registry);
      itemClassCache.set(registry, Item);
    }
    return Item.fromNotch(packetItem);
  }
  const entry = packetItem.itemId != null ? registry?.items?.[packetItem.itemId] : undefined;
  const entryName = typeof entry?.name === 'string' ? entry.name : undefined;
  if (!entryName) return null;
  return {
    type: packetItem.itemId,
    count: packetItem.itemCount ?? 1,
    metadata: 0,
    nbt: packetItem.nbtData ?? null,
    name: entryName,
  };
}

/**
 * In-place MC 1.20.1 (protocol 763) smithing table fix: prismarine-windows still constructs
 * the pre-1.20 39-slot (3+36) window, whereas 1.20.1 servers send 40 slots (4+36: template,
 * base, addition, result). Mutating the window instance before window_items / bindWindow
 * restores exact 40-slot alignment without importing prismarine-windows.
 */
export function patchSmithingWindow1201(window: WindowLike | null | undefined): boolean {
  if (!window || typeof window !== 'object') return false;
  const rawType = String(window.type ?? '').replace(/^minecraft:/, '');
  if (rawType !== 'smithing' && rawType !== 'smithing_table') return false;
  if (!Array.isArray(window.slots)) return false;
  if (window.slots.length === 39 && window.inventoryStart === 3) {
    window.slots.push(null);
    window.inventoryStart = 4;
    window.inventoryEnd = 40;
    window.hotbarStart = 31;
    window.craftingResultSlot = 3;
    return true;
  }
  return false;
}

// Only packet payloads write these slots. An open container's player section
// aliases 9..44; it is not a second copy of the player's inventory.
export class PlayerSlots {
  craftingSlots = new Map<number, PlayerSlotEntry>();
  slots = new Map<number, PlayerSlotEntry>();
  armorSlots = new Map<number, PlayerSlotEntry>();
  slotRevisions = new Map<number, number>();
  #revSeq = 0;
  #resetFloor = 0;
  #hydrated = false;
  craftingSeq = 0;
  seq = 0;
  armorSeq = 0;
  windowGeneration = 0;
  current: PlayerWindowOwner | null = null;
  closed: Partial<PlayerWindowOwner> | null = null;
  inventoryStateStale = false;
  windowOwners = new WeakMap<WindowLike, number>();
  seenIds = new Set<number>();

  get revision(): number { return this.#revSeq; }

  get hydrated(): boolean {
    return this.#hydrated;
  }

  slotRevision(slot: number): number {
    if (!Number.isInteger(slot)) return this.#resetFloor;
    return this.slotRevisions.get(slot) ?? this.#resetFloor;
  }

  heldToolSnapshot(bot: MineflayerBotLike | null | undefined, opts: { hand?: number | string; slot?: number | null } = {}): HeldToolSnapshot {
    return heldToolSnapshot(bot, this, opts);
  }

  open(id: number): void {
    this.current = {
      id,
      generation: ++this.windowGeneration,
      needsContents: this.seenIds.has(id),
      properties: new Map<number, number>(),
    };
    this.seenIds.add(id);
    this.closed = null;
  }

  bindWindow(window: WindowLike | null | undefined): void {
    patchSmithingWindow1201(window);
    if (!window || this.windowOwners.has(window)) return;
    if (!this.current) this.open(window.id);
    const current = this.current;
    if (!current || current.id !== window.id || current.window) return;
    current.window = window;
    this.windowOwners.set(window, current.generation);
  }

  setWindowProperty(windowId: number, property: number, value: number): boolean {
    if (!this.current || this.current.id !== windowId || !Number.isInteger(property)) return false;
    this.current.properties ??= new Map<number, number>();
    this.current.properties.set(property, value);
    return true;
  }

  close(window: WindowLike | null | undefined): void {
    if (window?.id === 0 && !this.current) {
      this.windowGeneration++;
      this.closed = null;
      return;
    }
    if (window && this.current?.id === window.id && !this.current.window) this.bindWindow(window);
    if (!this.current || !window || this.windowOwners.get(window) !== this.current.generation) return;
    this.inventoryStateStale = true;
    this.closed = { ...this.current, generation: ++this.windowGeneration };
    this.current = null;
  }

  reset(): void {
    this.windowGeneration++;
    this.current = this.closed = null;
    this.inventoryStateStale = false;
    this.craftingSlots.clear();
    this.slots.clear();
    this.armorSlots.clear();
    this.slotRevisions.clear();
    this.seenIds.clear();
    this.#resetFloor = ++this.#revSeq;
    this.#hydrated = false;
    this.craftingSeq = 0;
  }

  item(slot: number | null | undefined): PlayerSlotEntry | null {
    if (slot == null) return null;
    if (slot >= 0 && slot <= 4) return this.craftingSlots.get(slot) ?? null;
    return (slot >= 5 && slot <= 8 ? this.armorSlots : this.slots).get(slot) ?? null;
  }

  snapshotSlots({ includeCrafting = false, includeArmor = true }: { includeCrafting?: boolean; includeArmor?: boolean } = {}): Map<number, PlayerSlotEntry> {
    const out = new Map<number, PlayerSlotEntry>();
    if (includeCrafting) {
      for (const [slot, entry] of this.craftingSlots) out.set(slot, structuredClone(entry));
    }
    if (includeArmor) {
      for (const [slot, entry] of this.armorSlots) out.set(slot, structuredClone(entry));
    }
    for (const [slot, entry] of this.slots) out.set(slot, structuredClone(entry));
    return out;
  }

  apply(
    bot: MineflayerBotLike,
    packet: SlotPacketLike,
    bulk: boolean,
  ): { inventory?: boolean; armor?: boolean; crafting?: boolean } {
    let start = 0;
    let end = 46;
    const player = packet.windowId === 0;
    const directPlayer = !bulk && packet.windowId === -2;
    if (player && bulk) this.inventoryStateStale = false;
    if (!player && !directPlayer) {
      const owner = this.current ?? this.closed;
      if (!owner || owner.generation !== this.windowGeneration || owner.id !== packet.windowId) return {};
      if (this.current && !owner.window) this.bindWindow(bot.currentWindow);
      const window = owner.window;
      if (!window || (this.current ? bot.currentWindow !== window : bot.currentWindow != null)) return {};
      // Container IDs are recycled. A full list of the right shape starts the
      // new inventory stream; an isolated slot cannot establish that boundary.
      if (bulk && (!Array.isArray(packet.items) || packet.items.length !== window.slots.length)) return {};
      if (owner.needsContents && (!bulk || !this.current)) return {};
      owner.needsContents = false;
      start = window.inventoryStart ?? 0;
      end = Math.min(start + 36, window.inventoryEnd ?? window.slots.length);
    }

    let inventory = false;
    let armor = false;
    let crafting = false;
    const writeSlot = (slot: number, item: RawPacketSlotLike | null | undefined) => {
      const isCraft = slot <= 4;
      const isArmor = !isCraft && slot < 9;
      const ledger = isCraft ? this.craftingSlots : isArmor ? this.armorSlots : this.slots;
      const baseSeq = isCraft ? this.craftingSeq : isArmor ? this.armorSeq : this.seq;
      const count = item?.itemCount ?? 1;
      const present = Boolean(item && item.present !== false && item.itemId !== -1 && count > 0);
      const regItem = present && item?.itemId != null ? bot.registry?.items?.[item.itemId] : undefined;
      const name = typeof regItem?.name === 'string' ? regItem.name : null;
      const prev = ledger.get(slot);
      let nextEntry: PlayerSlotEntry | null = null;
      if (present && item && (name || item.itemId != null)) {
        const nbt = item.nbtData ?? item.nbt ?? null;
        const dmg = extractItemDamage(nbt);
        nextEntry = {
          state: name ? 'known' : 'present_unknown',
          ...(item.itemId != null ? { itemId: item.itemId } : {}),
          ...(name != null ? { name } : {}),
          count,
          nbt,
          ...(dmg != null ? { damage: dmg } : {}),
          seq: baseSeq + 1,
        };
        ledger.set(slot, nextEntry);
      } else {
        ledger.delete(slot);
      }
      if (!sameEntry(prev, nextEntry)) {
        this.slotRevisions.set(slot, ++this.#revSeq);
      }
      if (isCraft) {
        if (present || prev) crafting = true;
      } else if (isArmor) {
        armor = true;
      } else {
        inventory = true;
      }
    };

    const update = (index: unknown, item: RawPacketSlotLike | null | undefined) => {
      if (typeof index !== 'number' || !Number.isInteger(index) || index < start || index >= end) return;
      const slot = player ? index : 9 + index - start;
      writeSlot(slot, item);
    };

    if (directPlayer) {
      const mappedSlot = mapPlayerSetSlot(packet.slot);
      if (mappedSlot == null) return {};
      writeSlot(mappedSlot, packet.item);
      bot.inventory?.updateSlot?.(mappedSlot, toUpdateSlotItem(bot, packet.item));
    } else if (bulk) {
      const items = packet.items ?? [];
      for (let i = start; i < end && i < items.length; i++) update(i, items[i]);
    } else {
      update(packet.slot, packet.item);
    }

    if (crafting) this.craftingSeq++;
    if (inventory) { this.seq++; this.#hydrated = true; }
    if (armor) { this.armorSeq++; this.#hydrated = true; }
    if (player && bulk) this.#hydrated = true;
    return { inventory, armor, crafting };
  }

  totals(): Record<string, number> {
    const result: Record<string, number> = Object.create(null);
    for (const entry of this.slots.values()) {
      if (entry.state !== 'present_unknown' && entry.name) {
        result[entry.name] = (result[entry.name] ?? 0) + entry.count;
      }
    }
    return result;
  }

  count(name: string, lastSlot = 45): number {
    let count = 0;
    for (const [slot, entry] of this.slots) {
      if (slot <= lastSlot && entry.state !== 'present_unknown' && entry.name === name) count += entry.count;
    }
    return count;
  }
}
