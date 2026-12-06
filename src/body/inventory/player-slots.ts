import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { readEntityMetadata1201 } from '../../contracts/index.js';

const require = createRequire(import.meta.url);
const prismarineItem = require('prismarine-item');
const itemClassCache = new WeakMap();

export const equipmentSlots: Record<string, number> = { head: 5, torso: 6, legs: 7, feet: 8, 'off-hand': 45 };

export const handSlot = (bot: any) => {
  const slot = bot.quickBarSlot == null ? bot.heldItem?.slot : 36 + bot.quickBarSlot;
  return Number.isInteger(slot) && slot >= 36 && slot <= 44 ? slot : null;
};

export function readAuthoritativeItems<T extends { slot: number; name: string }>(
  ledger: { item: (slot: number) => { name?: string } | null | undefined },
  bot: { inventory: { slots: Array<T | null | undefined> } },
  start = 9,
  end = 46,
): T[] {
  return bot.inventory.slots.slice(start, end).filter((i): i is T => Boolean(i && ledger.item(i.slot)?.name === i.name));
}

export const safeDroppedItem = (bot: any, e: any) => {
  const ix = bot?.registry?.supportFeature?.('metadataIxOfItem');
  return ix != null && readEntityMetadata1201(e, ix) ? (e.getDroppedItem?.() ?? null) : null;
};

export function playerWindowSlot(slot: any, inventoryStart = 9, external = false) {
  return external ? (slot >= 9 && slot <= 44 ? inventoryStart + slot - 9 : null) : slot;
}

export function mapPlayerSetSlot(slot: any) {
  if (!Number.isInteger(slot)) return null;
  if (slot >= 0 && slot <= 8) return slot + 36;
  if (slot >= 9 && slot <= 35) return slot;
  if (slot >= 36 && slot <= 39) return 44 - slot;
  if (slot === 40) return 45;
  return null;
}

export function extractItemDamage(nbt: any) {
  if (!nbt || typeof nbt !== 'object') return null;
  const raw =
    nbt.value?.Damage?.value ??
    (typeof nbt.value?.Damage === 'number' ? nbt.value.Damage : undefined) ??
    nbt.Damage ??
    nbt.damage;
  return Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
}

export function extractItemEnchants(nbt: any, fallback = null) {
  const rawList =
    nbt?.value?.Enchantments?.value?.value ??
    nbt?.value?.StoredEnchantments?.value?.value ??
    nbt?.Enchantments ??
    nbt?.StoredEnchantments ??
    null;
  let source = Array.isArray(rawList) ? rawList : null;
  if (!source && Array.isArray(fallback)) source = fallback;
  if (!source || source.length === 0) return [];
  const out = [];
  for (const entry of source) {
    if (!entry || typeof entry !== 'object') continue;
    const rawName = entry.id?.value ?? entry.id ?? entry.name?.value ?? entry.name ?? null;
    if (typeof rawName !== 'string' || !rawName) continue;
    const name = rawName.replace(/^minecraft:/, '');
    const rawLvl = entry.lvl?.value ?? entry.lvl ?? entry.level ?? 1;
    const lvl = Number.isInteger(rawLvl) ? rawLvl : 1;
    out.push({ name, lvl });
  }
  out.sort((a, b) => a.name.localeCompare(b.name) || a.lvl - b.lvl);
  return out;
}

/**
 * Captures the authoritative held-tool slot identity and revision snapshot,
 * preferring PlayerSlots over stale `bot.heldItem` metadata after tool breaks.
 */
export function heldToolSnapshot(bot: any, ledger: any = null, { hand = 0, slot = null }: { hand?: number | string; slot?: number | null } = {}) {
  const offHand = hand === 1 || hand === 'offhand' || hand === 'off-hand';
  const targetSlot = slot != null ? slot : (offHand ? 45 : handSlot(bot));
  const quickBarSlot = Number.isInteger(bot?.quickBarSlot)
    ? bot.quickBarSlot
    : (targetSlot != null && targetSlot >= 36 && targetSlot <= 44 ? targetSlot - 36 : null);

  const botItem = targetSlot === 45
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
  const ledgerItem = (ledger && targetSlot != null && typeof ledger.item === 'function')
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
      const botDmg = extractItemDamage(botItem.nbt) ?? (Number.isInteger(botItem.durabilityUsed) ? botItem.durabilityUsed : null);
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
  const nbt = present && effective.nbt ? structuredClone(effective.nbt) : null;
  const enchants = present
    ? extractItemEnchants(nbt, !staleBotMismatch ? botItem?.enchants : null)
    : [];
  const itemId = present ? (effective.itemId ?? effective.type ?? null) : null;

  return {
    slot: targetSlot,
    quickBarSlot,
    slotRev,
    inventorySeq,
    source: ledgerActive ? (present ? 'ledger' : 'empty') : (present ? 'bot' : 'empty'),
    present,
    state: present ? (effective.state ?? (effective.name ? 'known' : 'present_unknown')) : 'empty',
    itemId,
    type: itemId,
    name: present ? (effective.name ?? null) : null,
    count: present ? (effective.count ?? 1) : 0,
    damage: present ? (effective.damage ?? extractItemDamage(nbt) ?? (Number.isInteger(effective.durabilityUsed) ? effective.durabilityUsed : null)) : null,
    nbt,
    enchants,
    staleBotMismatch,
  };
}

/**
 * Checks whether two held-tool snapshots represent a compatible tool across a
 * single active dig (same slot, presence, item identity, and enchantments).
 */
export function isCompatibleHeldTool(beforeSnap: any, afterSnap: any) {
  if (!beforeSnap || !afterSnap) return false;
  if (beforeSnap.slot !== afterSnap.slot) return false;
  if (Boolean(beforeSnap.present) !== Boolean(afterSnap.present)) return false;
  if (!beforeSnap.present && !afterSnap.present) return true;
  if ((beforeSnap.name ?? null) !== (afterSnap.name ?? null)) return false;
  if (beforeSnap.itemId != null && afterSnap.itemId != null && beforeSnap.itemId !== afterSnap.itemId) return false;
  return isDeepStrictEqual(beforeSnap.enchants ?? [], afterSnap.enchants ?? []);
}

function normalizeSlotMap(source: any) {
  if (!source) return new Map();
  if (source instanceof Map) return source;
  if (Array.isArray(source)) {
    const out = new Map();
    for (let i = 0; i < source.length; i++) {
      if (source[i] != null) out.set(i, source[i]);
    }
    return out;
  }
  const out = new Map();
  for (const [k, v] of Object.entries(source)) {
    if (v != null) out.set(Number(k), v);
  }
  return out;
}

function sameEntry(a: any, b: any) {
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

export function diffSlotSnapshots(beforeSource: any, afterSource: any) {
  const beforeMap = normalizeSlotMap(beforeSource);
  const afterMap = normalizeSlotMap(afterSource);
  const keys = [...new Set([...beforeMap.keys(), ...afterMap.keys()])].sort((a, b) => a - b);
  const diffs = [];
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

export function toUpdateSlotItem(bot: any, packetItem: any) {
  if (
    !packetItem ||
    packetItem.present === false ||
    packetItem.itemId === -1 ||
    (packetItem.itemCount != null && packetItem.itemCount <= 0)
  ) {
    return null;
  }
  if (typeof bot.registry?.supportFeature === 'function') {
    let Item = itemClassCache.get(bot.registry);
    if (!Item) {
      Item = prismarineItem(bot.registry);
      itemClassCache.set(bot.registry, Item);
    }
    return Item.fromNotch(packetItem);
  }
  const entry = bot.registry?.items?.[packetItem.itemId];
  if (!entry) return null;
  return {
    type: packetItem.itemId,
    count: packetItem.itemCount ?? 1,
    metadata: 0,
    nbt: packetItem.nbtData ?? null,
    name: entry.name,
  };
}

/**
 * In-place MC 1.20.1 (protocol 763) smithing table fix: prismarine-windows still constructs
 * the pre-1.20 39-slot (3+36) window, whereas 1.20.1 servers send 40 slots (4+36: template,
 * base, addition, result). Mutating the window instance before window_items / bindWindow
 * restores exact 40-slot alignment without importing prismarine-windows.
 */
export function patchSmithingWindow1201(window: any) {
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
  craftingSlots = new Map();
  slots = new Map();
  armorSlots = new Map();
  slotRevisions = new Map();
  #revSeq = 0;
  #resetFloor = 0;
  #hydrated = false;
  craftingSeq = 0;
  seq = 0;
  armorSeq = 0;
  windowGeneration = 0;
  current: any = null;
  closed: any = null;
  inventoryStateStale = false;
  windowOwners = new WeakMap();
  seenIds = new Set();

  get revision() { return this.#revSeq; }

  get hydrated() {
    return this.#hydrated;
  }

  slotRevision(slot: any) {
    if (!Number.isInteger(slot)) return this.#resetFloor;
    return this.slotRevisions.get(slot) ?? this.#resetFloor;
  }

  heldToolSnapshot(bot: any, opts: Record<string, any> = {}) {
    return heldToolSnapshot(bot, this, opts);
  }

  open(id: any) {
    this.current = {
      id,
      generation: ++this.windowGeneration,
      needsContents: this.seenIds.has(id),
      properties: new Map(),
    };
    this.seenIds.add(id);
    this.closed = null;
  }

  bindWindow(window: any) {
    patchSmithingWindow1201(window);
    if (!window || this.windowOwners.has(window)) return;
    if (!this.current) this.open(window.id);
    const current = this.current;
    if (current.id !== window.id || current.window) return;
    current.window = window;
    this.windowOwners.set(window, current.generation);
  }

  setWindowProperty(windowId: any, property: any, value: any) {
    if (!this.current || this.current.id !== windowId || !Number.isInteger(property)) return false;
    this.current.properties ??= new Map();
    this.current.properties.set(property, value);
    return true;
  }

  close(window: any) {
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

  reset() {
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

  item(slot: any) {
    if (slot >= 0 && slot <= 4) return this.craftingSlots.get(slot);
    return (slot >= 5 && slot <= 8 ? this.armorSlots : this.slots).get(slot);
  }

  snapshotSlots({ includeCrafting = false, includeArmor = true }: Record<string, any> = {}) {
    const out = new Map();
    if (includeCrafting) {
      for (const [slot, entry] of this.craftingSlots) out.set(slot, structuredClone(entry));
    }
    if (includeArmor) {
      for (const [slot, entry] of this.armorSlots) out.set(slot, structuredClone(entry));
    }
    for (const [slot, entry] of this.slots) out.set(slot, structuredClone(entry));
    return out;
  }

  apply(bot: any, packet: any, bulk: any) {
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
      if (bulk && packet.items.length !== window.slots.length) return {};
      if (owner.needsContents && (!bulk || !this.current)) return {};
      owner.needsContents = false;
      start = window.inventoryStart;
      end = Math.min(start + 36, window.inventoryEnd);
    }

    let inventory = false;
    let armor = false;
    let crafting = false;
    const writeSlot = (slot: any, item: any) => {
      const isCraft = slot <= 4;
      const isArmor = !isCraft && slot < 9;
      const ledger = isCraft ? this.craftingSlots : isArmor ? this.armorSlots : this.slots;
      const baseSeq = isCraft ? this.craftingSeq : isArmor ? this.armorSeq : this.seq;
      const count = item?.itemCount ?? 1;
      const present = Boolean(item && item.present !== false && item.itemId !== -1 && count > 0);
      const name = present ? bot.registry?.items?.[item.itemId]?.name ?? null : null;
      const prev = ledger.get(slot);
      let nextEntry = null;
      if (present && (name || item.itemId != null)) {
        const nbt = item.nbtData ?? item.nbt ?? null;
        nextEntry = {
          state: name ? 'known' : 'present_unknown',
          itemId: item.itemId,
          name,
          count,
          nbt,
          damage: extractItemDamage(nbt),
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

    const update = (index: any, item: any) => {
      if (!Number.isInteger(index) || index < start || index >= end) return;
      const slot = player ? index : 9 + index - start;
      writeSlot(slot, item);
    };

    if (directPlayer) {
      const mappedSlot = mapPlayerSetSlot(packet.slot);
      if (mappedSlot == null) return {};
      writeSlot(mappedSlot, packet.item);
      bot.inventory?.updateSlot?.(mappedSlot, toUpdateSlotItem(bot, packet.item));
    } else if (bulk) {
      for (let i = start; i < end && i < packet.items.length; i++) update(i, packet.items[i]);
    } else {
      update(packet.slot, packet.item);
    }

    if (crafting) this.craftingSeq++;
    if (inventory) { this.seq++; this.#hydrated = true; }
    if (armor) { this.armorSeq++; this.#hydrated = true; }
    if (player && bulk) this.#hydrated = true;
    return { inventory, armor, crafting };
  }

  totals() {
    const result = Object.create(null);
    for (const entry of this.slots.values()) {
      if (entry.state !== 'present_unknown' && entry.name) {
        result[entry.name] = (result[entry.name] ?? 0) + entry.count;
      }
    }
    return result;
  }

  count(name: any, lastSlot = 45) {
    let count = 0;
    for (const [slot, entry] of this.slots) {
      if (slot <= lastSlot && entry.state !== 'present_unknown' && entry.name === name) count += entry.count;
    }
    return count;
  }
}
