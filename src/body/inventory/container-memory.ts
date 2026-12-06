import type { SlotItemLike, Vec3Like } from '../protocol/types.js';

export interface ContainerPos {
  x: number;
  y: number;
  z: number;
}

export interface ContainerMemoryRecord {
  key: string;
  epoch: number;
  dimension: string;
  canonicalPos: ContainerPos;
  partnerPos: ContainerPos | null;
  title: unknown;
  containerType: string | number | null;
  slots: Array<SlotItemLike | null | undefined>;
  updatedAt: number;
  stale: boolean;
  sharedEnderChest?: boolean;
}

export interface EnderChestRecord {
  slots: Array<SlotItemLike | null | undefined>;
  updatedAt: number;
  title: unknown;
}

export interface ContainerSnapshotInput {
  epoch?: number;
  dimension?: string | null;
  pos?: Vec3Like | null;
  partnerPos?: Vec3Like | null;
  title?: unknown;
  containerType?: string | number | null;
  slots?: Array<SlotItemLike | null | undefined>;
  updatedAt?: number;
}

export interface ContainerLookupInput {
  epoch?: number;
  dimension?: string | null;
  pos?: Vec3Like | null;
}

export interface ContainerQueryOptions {
  radius?: number;
  origin?: Vec3Like | null;
  epoch?: number;
  dimension?: string;
  includeStale?: boolean;
}

function floorPos(pos: Vec3Like | null | undefined): ContainerPos | null {
  if (!pos || typeof pos !== 'object') return null;
  const x = Math.floor(Number(pos.x));
  const y = Math.floor(Number(pos.y));
  const z = Math.floor(Number(pos.z));
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x, y, z };
}

function posString(p: ContainerPos): string {
  return `${p.x},${p.y},${p.z}`;
}

function comparePos(a: ContainerPos, b: ContainerPos): number {
  if (a.y !== b.y) return a.y - b.y;
  if (a.x !== b.x) return a.x - b.x;
  return a.z - b.z;
}

function samePos(a: ContainerPos | null, b: ContainerPos | null): boolean {
  return Boolean(a && b && a.x === b.x && a.y === b.y && a.z === b.z);
}

function canonicalPositions(
  pos: Vec3Like | null | undefined,
  partnerPos: Vec3Like | null | undefined,
): { canonicalPos: ContainerPos | null; otherPos: ContainerPos | null } {
  const p1 = floorPos(pos);
  if (!p1) return { canonicalPos: null, otherPos: null };
  const p2 = floorPos(partnerPos);
  if (!p2 || samePos(p1, p2)) return { canonicalPos: p1, otherPos: null };
  return comparePos(p1, p2) <= 0
    ? { canonicalPos: p1, otherPos: p2 }
    : { canonicalPos: p2, otherPos: p1 };
}

function lookupKey(epoch: number | null | undefined, dimension: string | null | undefined, pos: ContainerPos): string {
  return `${epoch ?? 0}|${dimension ?? 'overworld'}|${posString(pos)}`;
}

function cloneSlots(slots: Array<SlotItemLike | null | undefined> | unknown): Array<SlotItemLike | null | undefined> {
  if (!Array.isArray(slots)) return [];
  return slots.map((s) => (s && typeof s === 'object' ? { ...(s as SlotItemLike) } : (s as null | undefined)));
}

function distSq(a: ContainerPos, b: Vec3Like): number {
  const dx = (a.x + 0.5) - b.x;
  const dy = (a.y + 0.5) - b.y;
  const dz = (a.z + 0.5) - b.z;
  return dx * dx + dy * dy + dz * dz;
}

/**
 * Pure LRU container memory store (cap 64) keyed by (epoch, dimension, canonicalPos)
 * with canonical double-chest keying, chunk/pos invalidation, and radius queries.
 */
function isEnderChestType(t: unknown): boolean {
  return typeof t === 'string' && t.replace(/^minecraft:/, '').toLowerCase() === 'ender_chest';
}

const MAX_ENDER_EPOCHS = 4;

export class ContainerMemory {
  #maxEntries: number;
  #entries = new Map<string, ContainerMemoryRecord>();     // entryKey -> record (LRU insertion order)
  #posIndex = new Map<string, string>();                   // lookupKey(epoch, dimension, halfPos) -> entryKey
  #enderContents = new Map<number, EnderChestRecord>();    // epoch -> { slots, updatedAt, title }

  constructor({ maxEntries = 64 }: { maxEntries?: number } = {}) {
    this.#maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  get size(): number {
    return this.#entries.size;
  }

  recordSnapshot({
    epoch = 0,
    dimension = 'overworld',
    pos,
    partnerPos = null,
    title = null,
    containerType = null,
    slots = [],
    updatedAt = Date.now(),
  }: ContainerSnapshotInput = {}): ContainerMemoryRecord | null {
    const { canonicalPos, otherPos } = canonicalPositions(pos, partnerPos);
    if (!canonicalPos) return null;

    const dim = String(dimension ?? 'overworld');
    const ep = epoch ?? 0;

    // Remove any pre-existing single or merged records overlapping either half
    this.invalidatePos({ epoch: ep, dimension: dim, pos: canonicalPos });
    if (otherPos) {
      this.invalidatePos({ epoch: ep, dimension: dim, pos: otherPos });
    }

    while (this.#entries.size >= this.#maxEntries) {
      const oldestKey = this.#entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.#deleteKey(oldestKey);
    }

    const entryKey = lookupKey(ep, dim, canonicalPos);
    const clonedSlots = cloneSlots(slots);
    const isEnder = isEnderChestType(containerType);
    if (isEnder) {
      if (this.#enderContents.has(ep)) this.#enderContents.delete(ep);
      while (this.#enderContents.size >= MAX_ENDER_EPOCHS) {
        const oldestEpoch = this.#enderContents.keys().next().value;
        if (oldestEpoch === undefined) break;
        this.#enderContents.delete(oldestEpoch);
      }
      this.#enderContents.set(ep, { slots: clonedSlots, updatedAt, title });
      for (const existing of this.#entries.values()) {
        if (existing.epoch === ep && isEnderChestType(existing.containerType)) {
          existing.slots = cloneSlots(clonedSlots);
          existing.updatedAt = updatedAt;
          existing.stale = false;
        }
      }
    }
    const record: ContainerMemoryRecord = {
      key: entryKey,
      epoch: ep,
      dimension: dim,
      canonicalPos,
      partnerPos: otherPos,
      title,
      containerType,
      slots: clonedSlots,
      updatedAt,
      stale: false,
      ...(isEnder && { sharedEnderChest: true }),
    };

    this.#entries.set(entryKey, record);
    this.#posIndex.set(lookupKey(ep, dim, canonicalPos), entryKey);
    if (otherPos) {
      this.#posIndex.set(lookupKey(ep, dim, otherPos), entryKey);
    }
    return record;
  }

  getEnderChest(epoch = 0): EnderChestRecord | null {
    const shared = this.#enderContents.get(epoch ?? 0);
    return shared ? { ...shared, slots: cloneSlots(shared.slots) } : null;
  }

  get({ epoch = 0, dimension = 'overworld', pos }: ContainerLookupInput = {}): ContainerMemoryRecord | null {
    const p = floorPos(pos);
    if (!p) return null;
    const entryKey = this.#posIndex.get(lookupKey(epoch, dimension, p));
    if (!entryKey) return null;
    const record = this.#entries.get(entryKey);
    if (!record) return null;
    // Touch LRU
    this.#entries.delete(entryKey);
    this.#entries.set(entryKey, record);
    return record;
  }

  markStaleByChunk(chunkX: number, chunkZ: number, epoch?: number, dimension?: string): number {
    let count = 0;
    for (const record of this.#entries.values()) {
      if (epoch !== undefined && record.epoch !== epoch) continue;
      if (dimension !== undefined && record.dimension !== dimension) continue;
      const inMain =
        Math.floor(record.canonicalPos.x / 16) === chunkX &&
        Math.floor(record.canonicalPos.z / 16) === chunkZ;
      const inPartner =
        record.partnerPos !== null &&
        Math.floor(record.partnerPos.x / 16) === chunkX &&
        Math.floor(record.partnerPos.z / 16) === chunkZ;
      if (inMain || inPartner) {
        if (!record.stale) count++;
        record.stale = true;
      }
    }
    return count;
  }

  invalidatePos({ epoch = 0, dimension = 'overworld', pos }: ContainerLookupInput = {}): boolean {
    const p = floorPos(pos);
    if (!p) return false;
    const lk = lookupKey(epoch, dimension, p);
    const entryKey = this.#posIndex.get(lk);
    if (!entryKey) return false;
    return this.#deleteKey(entryKey);
  }

  clearEpoch(epoch?: number): void {
    if (epoch === undefined) {
      this.#entries.clear();
      this.#posIndex.clear();
      this.#enderContents.clear();
      return;
    }
    this.#enderContents.delete(epoch);
    for (const [entryKey, record] of [...this.#entries.entries()]) {
      if (record.epoch === epoch) this.#deleteKey(entryKey);
    }
  }

  query(
    radiusOrOpts?: number | ContainerQueryOptions,
    originArg: Vec3Like | null = null,
    optsArg: ContainerQueryOptions = {},
  ): ContainerMemoryRecord[] {
    let radius: number;
    let origin: Vec3Like | null | undefined;
    let opts: ContainerQueryOptions;
    if (radiusOrOpts && typeof radiusOrOpts === 'object') {
      opts = radiusOrOpts;
      radius = opts.radius ?? 32;
      origin = opts.origin;
    } else {
      radius = radiusOrOpts ?? 32;
      origin = originArg;
      opts = optsArg ?? {};
    }
    const maxSq = radius * radius;
    const { epoch, dimension, includeStale = true } = opts;
    const results: Array<{ record: ContainerMemoryRecord; distSq: number }> = [];
    for (const record of this.#entries.values()) {
      if (epoch !== undefined && record.epoch !== epoch) continue;
      if (dimension !== undefined && record.dimension !== dimension) continue;
      if (!includeStale && record.stale) continue;
      let d2 = origin ? distSq(record.canonicalPos, origin) : 0;
      if (origin && record.partnerPos) {
        d2 = Math.min(d2, distSq(record.partnerPos, origin));
      }
      if (!origin || d2 <= maxSq) {
        results.push({ record, distSq: d2 });
      }
    }
    results.sort((a, b) => a.distSq - b.distSq);
    return results.map((r) => r.record);
  }

  #deleteKey(entryKey: string): boolean {
    const record = this.#entries.get(entryKey);
    if (!record) return false;
    this.#entries.delete(entryKey);
    this.#posIndex.delete(lookupKey(record.epoch, record.dimension, record.canonicalPos));
    if (record.partnerPos) {
      this.#posIndex.delete(lookupKey(record.epoch, record.dimension, record.partnerPos));
    }
    return true;
  }
}
