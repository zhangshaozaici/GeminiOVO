import { createHash } from 'node:crypto';
import {
  CONNECTION_STATES as C,
  formatItemZh,
  isHighValueDrop,
  isValidPoint,
} from '../contracts/index.js';
import { safeBodyDimension, safeBodyPos } from './body-accessors.js';
import type { SharedMemoryForgottenEvent, SharedMemoryStore } from './shared-memory-store.js';
import {
  resolveScopedOwner,
  resolveScopedWorld,
  worldSignatureFromIdentity,
  type SharedMemoryToolContext,
} from './shared-memory-tool.js';
import {
  asNumber,
  asRecord,
  asString,
  type DaemonBodyPortLike,
  type OwnerRegistryLike,
  type Point3,
  type ProfileMetaLike,
  type UnknownRecord,
} from './types.js';

const PICKUP_WINDOW_MS = 900;
const OFFER_WINDOW_MS = 6000;
const MAX_TRACKED_DROPS = 64;
const MAX_TRACKED_PICKUPS = 16;
const MAX_OFFERS = 8;
const MAX_OFFER_SEPARATION = 3;

const ZH_NUMBERS: Record<string, number> = {
  一: 1,
  两: 2,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

const EN_NUMBERS: Record<string, number> = {
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
};

const ZH_OFFER_RE =
  /^(?:我)?(给你)?(?:丢|扔|放|送)了\s*(?:(\d+|一|两|二|三|四|五|六|七|八|九|十)\s*([个颗块根把份组])?\s*)?([\p{L}\d_:]+?)(给你)?[。！!]?$/u;
const EN_OFFER_RE =
  /^(?:i\s+)?(?:dropped|threw|gave)(?:\s+you)?\s+(?:(\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten)\s+)?([a-z0-9_:\s-]+?)(?:\s+(?:for|to)\s+you)?[.!]?$/i;

interface TrackedOwnerOffer {
  ownerKey: string;
  ownerName: string | null;
  ownerUuid: string | null;
  pos: Point3;
  label: string;
  qty: number | null;
  at: number;
}

interface TrackedCuratorDrop {
  entityId: string | number;
  uuid: string | null;
  spawnSeq: number | string | null;
  item: string;
  count: number | null;
  pos: Point3 | null;
  at: number;
}

interface PendingCuratorPickup {
  entityId: string | number;
  item: string;
  count: number | null;
  countKnown?: boolean;
  inventorySeq: number;
  spawn: TrackedCuratorDrop | null;
  at: number;
}

interface InventoryBaseline {
  seq: number;
  counts: Map<string, number>;
}

interface InventoryGainWindow {
  seq: number;
  before: number;
  at: number;
  counts: Map<string, number>;
}

export interface SharedMemoryCuratorOptions {
  getBody: () => DaemonBodyPortLike | null | undefined;
  getOwners: () => OwnerRegistryLike | null | undefined;
  getProfile: () => string | null | undefined;
  getProfileMeta: (profile: string | null | undefined) => ProfileMetaLike | null | undefined;
  getEpoch: () => number;
  getState: () => string;
  isClosed: () => boolean;
  isDisconnecting: () => boolean;
  sharedMemoryStore: SharedMemoryStore;
  clock?: () => number;
}

function bareName(name: unknown): string {
  return typeof name === 'string' ? name.trim().replace(/^minecraft:/, '').toLowerCase() : '';
}

function normalizeUuid(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().replace(/-/g, '').toLowerCase();
  return clean || null;
}

function separation(a: Point3, b: Point3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function getMethod(target: unknown, key: string): ((...args: unknown[]) => unknown) | null {
  const rec = asRecord(target);
  const fn = rec?.[key];
  if (typeof fn !== 'function') return null;
  return (...args: unknown[]): unknown => fn.apply(rec, args);
}

function parseOfferText(raw: string): { label: string; qty: number | null } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const zh = ZH_OFFER_RE.exec(trimmed);
  if (zh && (zh[1] || zh[5]) && zh[4]) {
    const rawQty = zh[2];
    const unit = zh[3] ?? '';
    const parsedQty = unit === '组' ? null : (rawQty ? (ZH_NUMBERS[rawQty] ?? Number(rawQty)) : null);
    return {
      label: zh[4].trim(),
      qty: parsedQty && Number.isSafeInteger(parsedQty) && parsedQty > 0 ? parsedQty : null,
    };
  }

  const en = EN_OFFER_RE.exec(trimmed);
  if (en && en[2]) {
    const hasRecipient = /\b(?:you)\b/i.test(trimmed);
    if (!hasRecipient) return null;
    const rawQty = en[1]?.toLowerCase();
    const parsedQty = rawQty ? (EN_NUMBERS[rawQty] ?? Number(rawQty)) : null;
    const normalizedLabel = en[2].trim().toLowerCase().replace(/[\s-]+/g, '_').replace(/s$/, '');
    if (!normalizedLabel) return null;
    return {
      label: normalizedLabel,
      qty: parsedQty && Number.isSafeInteger(parsedQty) && parsedQty > 0 ? parsedQty : null,
    };
  }
  return null;
}

function offerLabelMatchesItem(label: string, item: string): boolean {
  if (!label || !item) return false;
  const itemBare = bareName(item);
  const labelBare = bareName(label);
  if (labelBare === itemBare) return true;
  if (labelBare.replace(/s$/, '') === itemBare || labelBare.replace(/es$/, '') === itemBare) return true;
  return label.trim() === formatItemZh(itemBare);
}

/**
 * Extracts verifiable two-party co-participation facts upstream and independently of
 * ambientChat, silent mode, chat cooldowns, and ephemeral EventLog TTLs.
 * Never triggers public chat (`say`) on its own and pauses cleanly whenever world
 * or owner identity is unknown or ambiguous.
 */
export class SharedMemoryCurator {
  private readonly getBody: SharedMemoryCuratorOptions['getBody'];
  private readonly getOwners: SharedMemoryCuratorOptions['getOwners'];
  private readonly getProfile: SharedMemoryCuratorOptions['getProfile'];
  private readonly getProfileMeta: SharedMemoryCuratorOptions['getProfileMeta'];
  private readonly getEpoch: SharedMemoryCuratorOptions['getEpoch'];
  private readonly getState: SharedMemoryCuratorOptions['getState'];
  private readonly isClosed: SharedMemoryCuratorOptions['isClosed'];
  private readonly isDisconnecting: SharedMemoryCuratorOptions['isDisconnecting'];
  private readonly sharedMemoryStore: SharedMemoryStore;
  private readonly clock: () => number;

  private readonly offers = new Map<string, TrackedOwnerOffer>();
  private readonly drops = new Map<string | number, TrackedCuratorDrop>();
  private readonly pickups = new Map<string | number, PendingCuratorPickup>();
  private inventory: InventoryBaseline | null = null;
  private gain: InventoryGainWindow | null = null;

  constructor(opts: SharedMemoryCuratorOptions) {
    this.getBody = opts.getBody;
    this.getOwners = opts.getOwners;
    this.getProfile = opts.getProfile;
    this.getProfileMeta = opts.getProfileMeta;
    this.getEpoch = opts.getEpoch;
    this.getState = opts.getState;
    this.isClosed = opts.isClosed;
    this.isDisconnecting = opts.isDisconnecting;
    this.sharedMemoryStore = opts.sharedMemoryStore;
    this.clock = opts.clock ?? (() => Date.now());
  }

  private toolContext(): SharedMemoryToolContext {
    return {
      getBody: this.getBody,
      getOwners: this.getOwners,
      getProfile: this.getProfile,
      getProfileMeta: this.getProfileMeta,
      sharedMemoryStore: this.sharedMemoryStore,
    };
  }

  resetForEpoch(): void {
    this.offers.clear();
    this.drops.clear();
    this.pickups.clear();
    this.inventory = null;
    this.gain = null;
  }

  purgeForgotten(event: SharedMemoryForgottenEvent): number {
    if (event.evidenceHashes.length === 0) return 0;
    const hashSet = new Set(event.evidenceHashes.map((h) => h.toLowerCase()));
    let removed = 0;
    for (const [entityId, pickup] of this.pickups) {
      const { spawn } = pickup;
      const count = pickup.countKnown === false ? 0 : (pickup.count ?? 0);
      if (!(count > 0)) continue;
      const dropToken = spawn?.uuid
        ? `uuid-${spawn.uuid}`
        : spawn && spawn.spawnSeq !== null
          ? `spawn-${spawn.spawnSeq}`
          : `ent-${pickup.entityId}-inv-${pickup.inventorySeq}`;
      const evidenceKey = `gift:${event.ownerKey}:${bareName(pickup.item)}:${count}:${dropToken}`;
      if (hashSet.has(sha256Hex(evidenceKey))) {
        this.pickups.delete(entityId);
        removed++;
      }
    }
    return removed;
  }

  private pruneOffers(now: number): void {
    for (const [key, offer] of this.offers) {
      if (now - offer.at > OFFER_WINDOW_MS) this.offers.delete(key);
    }
  }

  handleOwnerChat(msg: UnknownRecord | null | undefined): void {
    if (!msg || this.isClosed() || this.isDisconnecting()) return;
    const text = asString(msg.text) ?? '';
    const parsed = parseOfferText(text);
    if (!parsed) return;

    const owners = this.getOwners();
    const playerName = asString(msg.name) ?? null;
    const msgUuid = normalizeUuid(msg.uuid);
    const resolved = resolveScopedOwner(owners, { player: playerName, uuid: msgUuid });
    if (!resolved.ok) return;

    const body = this.getBody();
    const trackPlayerFn = getMethod(body, 'trackPlayer');
    const tracker = trackPlayerFn && playerName ? trackPlayerFn(playerName) : null;
    const tracked = asRecord(typeof tracker === 'function' ? tracker() : null);
    if (!isValidPoint(tracked?.pos)) return;
    const trackedUuid = normalizeUuid(tracked?.uuid);
    if (msgUuid && trackedUuid && msgUuid !== trackedUuid) return;
    if (resolved.owner.uuid && trackedUuid && resolved.owner.uuid !== trackedUuid) return;

    const now = this.clock();
    this.pruneOffers(now);
    const pos = tracked.pos as Point3;
    this.offers.set(resolved.owner.ownerKey, {
      ownerKey: resolved.owner.ownerKey,
      ownerName: resolved.owner.name ?? playerName,
      ownerUuid: resolved.owner.uuid ?? msgUuid ?? trackedUuid,
      pos: { x: pos.x, y: pos.y, z: pos.z },
      label: parsed.label,
      qty: parsed.qty,
      at: now,
    });
    if (this.offers.size > MAX_OFFERS) {
      const oldest = this.offers.keys().next().value;
      if (oldest !== undefined) this.offers.delete(oldest);
    }
  }

  handleDrop(packet: UnknownRecord | null | undefined, { discarded = false }: { discarded?: boolean } = {}): void {
    if (!packet || this.isClosed() || this.isDisconnecting()) return;
    if (packet.epoch !== undefined && packet.epoch !== this.getEpoch()) return;
    if (this.getState() !== C.READY) return;

    const dropRec = asRecord(packet.drop);
    const type = asString(packet.type);
    const rawEntityId = packet.entityId ?? dropRec?.id;
    const entityId = typeof rawEntityId === 'number' || typeof rawEntityId === 'string' ? rawEntityId : null;
    if (entityId == null) return;

    const now = this.clock();
    if (type === 'spawn') {
      const item = bareName(dropRec?.item ?? packet.item);
      if (!item) return;
      const rawPos = dropRec?.pos ?? packet.pos;
      const pos = isValidPoint(rawPos) ? { x: (rawPos as Point3).x, y: (rawPos as Point3).y, z: (rawPos as Point3).z } : null;
      const rawSpawnSeq = dropRec?.spawnSeq;
      const spawnSeq = typeof rawSpawnSeq === 'number' || typeof rawSpawnSeq === 'string' ? rawSpawnSeq : null;
      this.drops.set(entityId, {
        entityId,
        uuid: asString(dropRec?.uuid) ?? null,
        spawnSeq,
        item,
        count: asNumber(dropRec?.count ?? packet.count) ?? null,
        pos,
        at: now,
      });
      if (this.drops.size > MAX_TRACKED_DROPS) {
        const oldest = this.drops.keys().next().value;
        if (oldest !== undefined) this.drops.delete(oldest);
      }
      return;
    }

    if (type !== 'collect' && type !== 'despawn') return;
    const spawn = this.drops.get(entityId) ?? null;
    this.drops.delete(entityId);
    this.pickups.delete(entityId);
    if (type !== 'collect') return;

    const packetItem = bareName(packet.item ?? spawn?.item);
    if (packet.self !== true) {
      if (spawn && packetItem) {
        for (const [ownerKey, offer] of this.offers) {
          if (this.dropMatchesOffer(spawn, offer, packetItem, now)) {
            this.offers.delete(ownerKey);
          }
        }
      }
      return;
    }

    const inventorySeq = packet.inventorySeq;
    if (discarded || packet.recollected === true || !packetItem || typeof inventorySeq !== 'number' || !Number.isSafeInteger(inventorySeq)) {
      return;
    }

    this.pickups.set(entityId, {
      entityId,
      item: packetItem,
      count: asNumber(packet.count ?? spawn?.count) ?? null,
      countKnown: typeof packet.countKnown === 'boolean' ? packet.countKnown : undefined,
      inventorySeq,
      spawn,
      at: now,
    });
    if (this.pickups.size > MAX_TRACKED_PICKUPS) {
      const oldest = this.pickups.keys().next().value;
      if (oldest !== undefined) this.pickups.delete(oldest);
    }
    this.matchPickups(now);
  }

  handleInventory(): void {
    if (this.isClosed() || this.isDisconnecting()) return;
    const body = this.getBody();
    if (typeof body?.slotSnapshot !== 'function') return;
    const frame = asRecord(body.slotSnapshot());
    if (!frame) return;
    if (frame.stale || frame.epoch !== this.getEpoch()) {
      this.inventory = null;
      this.gain = null;
      this.pickups.clear();
      return;
    }
    const seq = asNumber(frame.inventorySeq);
    if (seq === undefined) return;
    const prev = this.inventory;
    if (seq === prev?.seq) return;

    const counts = new Map<string, number>();
    const slots = Array.isArray(frame.slots) ? frame.slots : [];
    for (const rawSlot of slots.slice(9, 46)) {
      const slot = asRecord(rawSlot);
      const name = bareName(slot?.name);
      const count = asNumber(slot?.count);
      if (name && count !== undefined) counts.set(name, (counts.get(name) ?? 0) + count);
    }
    this.inventory = { seq, counts };

    const now = this.clock();
    if (prev && seq > prev.seq) {
      const deltas = new Map<string, number>();
      const allNames = new Set([...counts.keys(), ...prev.counts.keys()]);
      for (const name of allNames) {
        const delta = (counts.get(name) ?? 0) - (prev.counts.get(name) ?? 0);
        if (delta !== 0) deltas.set(name, delta);
      }
      this.gain = { seq, before: prev.seq, at: now, counts: deltas };
    } else {
      this.gain = null;
    }
    this.matchPickups(now);
  }

  private dropMatchesOffer(drop: TrackedCuratorDrop | null, offer: TrackedOwnerOffer, item: string, now: number): boolean {
    return Boolean(
      drop &&
        now - offer.at <= OFFER_WINDOW_MS &&
        offerLabelMatchesItem(offer.label, item) &&
        drop.item === item &&
        drop.pos &&
        Math.abs(drop.at - offer.at) <= OFFER_WINDOW_MS &&
        separation(drop.pos, offer.pos) <= MAX_OFFER_SEPARATION,
    );
  }

  private matchPickups(now: number): void {
    const gain = this.gain;
    this.pruneOffers(now);
    for (const [entityId, pickup] of this.pickups) {
      if (now - pickup.at > PICKUP_WINDOW_MS) {
        this.pickups.delete(entityId);
        continue;
      }
      if (!gain || now - gain.at > PICKUP_WINDOW_MS || pickup.inventorySeq < gain.before || pickup.inventorySeq > gain.seq) {
        continue;
      }
      const item = bareName(pickup.item);
      const delta = gain.counts.get(item) ?? 0;
      const count = pickup.countKnown === false ? 0 : (pickup.count ?? 0);
      if (!(count > 0 && delta >= count)) continue;

      this.pickups.delete(entityId);
      gain.counts.set(item, delta - count);

      const { spawn } = pickup;
      if (!spawn || spawn.count !== count || delta !== count) continue;

      const matchingOffers: TrackedOwnerOffer[] = [];
      for (const offer of this.offers.values()) {
        if (!this.dropMatchesOffer(spawn, offer, item, now)) continue;
        if (offer.qty !== null && offer.qty !== count) continue;
        matchingOffers.push(offer);
      }
      // Ambiguous when 0 or >1 bound owners have matching offers -> do not guess.
      if (matchingOffers.length !== 1) continue;

      const offer = matchingOffers[0];
      const otherMatchingDropExists = [...this.drops.values()].some((d) => this.dropMatchesOffer(d, offer, item, now));
      if (otherMatchingDropExists) continue;

      this.offers.delete(offer.ownerKey);
      this.archiveVerifiedOwnerGift({ offer, pickup, spawn, item, count });
    }
  }

  private archiveVerifiedOwnerGift({
    offer,
    pickup,
    spawn,
    item,
    count,
  }: {
    offer: TrackedOwnerOffer;
    pickup: PendingCuratorPickup;
    spawn: TrackedCuratorDrop;
    item: string;
    count: number;
  }): void {
    const ctx = this.toolContext();
    const knownWorlds = this.sharedMemoryStore.listKnownWorldsSync();
    const world = resolveScopedWorld(ctx, { knownWorlds });
    if ((world.confidence !== 'explicit' && world.confidence !== 'verified') || !world.scopeKey) {
      // Unknown or ambiguous world identity -> pause automatic archival cleanly without guessing.
      return;
    }

    const ownerRes = resolveScopedOwner(this.getOwners(), {
      player: offer.ownerName,
      uuid: offer.ownerUuid,
    });
    if (!ownerRes.ok || ownerRes.owner.ownerKey !== offer.ownerKey) return;

    const dropToken = spawn.uuid
      ? `uuid-${spawn.uuid}`
      : spawn.spawnSeq !== null
        ? `spawn-${spawn.spawnSeq}`
        : `ent-${pickup.entityId}-inv-${pickup.inventorySeq}`;
    const evidenceKey = `gift:${ownerRes.owner.ownerKey}:${item}:${count}:${dropToken}`;
    const evidenceHash = sha256Hex(evidenceKey);
    const itemZh = formatItemZh(item);
    const ownerLabel = ownerRes.owner.name ?? '主人';
    const body = this.getBody();
    const dimension = safeBodyDimension(body);
    const pos = spawn.pos ?? safeBodyPos(body);

    const saved = this.sharedMemoryStore.recordCuratedSync({
      worldScopeKey: world.scopeKey,
      ownerKey: ownerRes.owner.ownerKey,
      ownerName: ownerRes.owner.name,
      kind: 'owner_gift',
      text: `${ownerLabel}送了我${count}个${itemZh}`,
      tags: [item, itemZh, '礼物', 'gift'],
      dimension,
      pos,
      evidence: {
        kind: 'owner_gift',
        verified: true,
        server_confirmed: true,
        ownerKey: ownerRes.owner.ownerKey,
        ownerName: ownerRes.owner.name,
        evidence_key: evidenceKey,
        inventory_delta: { [item]: count },
        item,
        count,
        drop_entity_id: pickup.entityId,
        ...(spawn.uuid ? { drop_uuid: spawn.uuid } : {}),
        ...(spawn.spawnSeq !== null ? { drop_spawn_seq: spawn.spawnSeq } : {}),
        inventory_seq: pickup.inventorySeq,
      },
      meta: {
        item,
        count,
        evidence_hash: evidenceHash,
        priority: isHighValueDrop(item) ? 2 : 1,
      },
    });

    if (saved.ok && !saved.skipped) {
      const sig = worldSignatureFromIdentity(world);
      if (sig) this.sharedMemoryStore.recordWorldSignatureSync(sig);
    }
  }
}
