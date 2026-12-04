import { EventEmitter } from 'node:events';
import { assertLegalCombatTarget, isHostileEntity, isNonCombatEntity, isPlayerEntity } from '../../policy/index.js';
import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX, LIMITS, mergeEffects } from '../../contracts/index.js';
import { BodyPort } from '../body-port-base.js';
import { BLOCK_TAGS, CARDINAL_FACES, LAVA_BLOCKS, WATER_VOLUME_BLOCKS, faceCoversUnitSquare } from '../world-query/index.js';
import { Goals, NavigationEngine, TerrainView, TripMemory, WorldGeometry, routeSpec } from '../navigation/index.js';
import { cell, distance, offset, withinPickupBox } from '../navigation/terrain.js';
import { selectCombatMode } from '../combat/encounter.js';
import { resolveAttackCooldownMs } from '../combat/melee.js';
import { CombatEvidenceTracker } from '../combat/evidence.js';
import {
  ARROW_ITEM_NAMES,
  ProjectileShotTracker,
  collectOtherPlayers,
  hasMultishotEnchant,
  isCrossbowLoaded,
  solveBallisticAim,
} from '../combat/projectile-763.js';
import { ContainerMemory } from '../inventory/container-memory.js';
import { diffSlotSnapshots, playerWindowSlot, PlayerSlots } from '../inventory/player-slots.js';
import {
  itemVariantKey,
  normalizeSlots,
  OFFHAND_SLOT,
  planDiscardCorridor,
  planRoomClear,
  resolveMaxStackSize,
  simulateCraft,
  STORAGE_SLOTS_END,
  STORAGE_SLOTS_START,
} from '../inventory/capacity.js';
import { occupiedByEntity } from '../placement-verifier.js';
import { isTransformToolItem, resolveToolTransformSpec } from '../world/placement-spec.js';
import { chooseMiningTool } from '../policies.js';
import { snapshotActiveReflex } from '../autonomy-stack.js';
import { isEyeSubmerged } from '../reflex/breath-plan.js';
import { TacticalContext } from '../world/tactical-context.js';

const key = (p: any) => [p.x, p.y, p.z].map(Math.floor).join(',');
const point = (p: any) => p && [p.x, p.y, p.z].every(Number.isFinite);
const sameCell = (a: any, b: any) => Boolean(a && b && a.x === b.x && a.y === b.y && a.z === b.z);
const blocked = (reason: any, extra: Record<string, any> = {}): Record<string, any> => ({ status: 'blocked', effects: FX.CONFIRMED, reason, dispatch: 'notSent', ...extra });
const notSent = (code: any, message: any, reason: any) => new ContractError(code, message, { details: { reason, dispatch: 'notSent', wholeCallNotSent: true } });
const placeSpec = (packet: any) => packet.placementSpec ?? packet.spec;
const placeFootprint = (packet: any) => packet.footprint ?? placeSpec(packet)?.footprint;
const recipes: Record<string, [Record<string, number>, number, boolean?]> = {
  oak_planks: [{ oak_log: 1 }, 4],
  stick: [{ oak_planks: 2 }, 4],
  crafting_table: [{ oak_planks: 4 }, 1],
  wooden_pickaxe: [{ oak_planks: 3, stick: 2 }, 1, true],
};
const EDIBLE_FIXTURE_FOODS = new Set(['cooked_beef', 'bread', 'apple', 'golden_apple']);
const NON_INTERACTABLE_ENTITY_NAMES = new Set([
  'item', 'experience_orb', 'arrow', 'spectral_arrow', 'trident', 'egg', 'ender_pearl',
  'experience_bottle', 'firework_rocket', 'fireball', 'small_fireball', 'dragon_fireball',
  'wither_skull', 'shulker_bullet', 'llama_spit', 'snowball', 'potion', 'fishing_bobber',
  'evoker_fangs', 'eye_of_ender', 'lightning_bolt', 'area_effect_cloud', 'falling_block',
  'marker', 'block_display', 'item_display', 'text_display',
]);
const isNonInteractableEntity = (e: any) => Boolean(
  e.item ||
  e.type === 'orb' ||
  e.type === 'projectile' ||
  NON_INTERACTABLE_ENTITY_NAMES.has(e.name)
);

// A deterministic, loaded flat pad with explicitly seeded resources. No fabricated drops or free recipes.
export class FakeBodyAdapter extends BodyPort {
  declare _activeControlKeys: any;
  declare _activeHold: any;
  declare _nextEntityId: number;
  declare _readiness: string;
  declare _tactical: any;
  declare activeControlKeys: any;
  declare armor: Record<string, any>;
  declare blockPolicy: any;
  declare chatLines: any[];
  declare clearRay: any;
  declare confirmations: any[];
  declare connected: boolean;
  declare containerMemory: ContainerMemory;
  declare containers: Map<any, any>;
  declare controls: Set<any>;
  declare cursor: any;
  declare dimensionMeta: any;
  declare entities: any[];
  declare epoch: number;
  declare excludedDropIds: Set<any>;
  declare expressions: any[];
  declare fallWaterAuthority: any;
  declare floorY: number;
  declare food: number;
  declare furnaces: Map<any, any>;
  declare health: number;
  declare heldItem: any;
  declare inventory: Record<string, any>;
  declare invSeq: number;
  declare isSleeping: boolean;
  declare logins: number;
  declare lookPoint: any;
  declare navigationMemory: any;
  declare navigationMode: any;
  declare pitch: number;
  declare placedStates: Map<any, any>;
  declare placementMode: string;
  declare placements: any[];
  declare placementScopes: WeakMap<object, any>;
  declare pos: { x: number; y: number; z: number };
  declare predictions: Map<any, any>;
  declare profile: any;
  declare settledPlacements: WeakSet<object>;
  declare shots: any[];
  declare shotTracker: any;
  declare slashCommands: any[];
  declare slotLedger: PlayerSlots;
  declare stopGeneration: number;
  declare stopLatch: any;
  declare verifier: any;
  declare view: any;
  declare voxelProps: Map<any, any>;
  declare voxels: Map<any, any>;
  declare walks: any[];
  declare worldDimension: string;
  declare yaw: number;

  get usesNavigationEngine() { return this.navigationMode === 'engine'; }

  probeNavigation(goalSet: any, routeSpecArg: Record<string, any> = {}, ctx: Record<string, any> = {}) {
    const epoch = ctx.epoch ?? this.epoch;
    const stopGeneration = ctx.stopGeneration ?? this.stopGeneration;
    const guard = () => {
      ctx.signal?.throwIfAborted?.();
      ctx.guard?.();
      if (epoch !== this.epoch) throw new ContractError(E.EPOCH_STALE, 'Body generation changed.');
      if (stopGeneration !== undefined && this.stopGeneration !== undefined && stopGeneration !== this.stopGeneration) {
        throw new ContractError(E.INTERRUPTED, 'Stop generation changed.');
      }
    };
    const nowPerf = performance.now();
    const wallRem = ctx.deadline != null ? Math.max(0, ctx.deadline - Date.now()) : Infinity;
    const timeoutRem = ctx.timeoutMs != null ? Math.max(0, ctx.timeoutMs) : Infinity;
    const baseDeadlineMs = ctx.deadlineMs != null ? ctx.deadlineMs : Infinity;
    const deadlineMs = Math.min(baseDeadlineMs, nowPerf + Math.min(wallRem, timeoutRem));
    const readCtx = {
      ...ctx,
      epoch,
      guard,
      ...(stopGeneration !== undefined && { stopGeneration }),
      ...(Number.isFinite(deadlineMs) && { deadlineMs }),
    };
    const host = this.navigationHost(readCtx);
    const denyWrite = () => { throw new ContractError(E.POLICY_DENIED, 'Read-only navigation probe cannot perform physical writes.'); };
    return new NavigationEngine({
      ...host,
      sendDig: denyWrite,
      useDoor: denyWrite,
      advanceVoxel: denyWrite,
      body: this,
      terrain: this.terrain(),
      blockPolicy: this.blockPolicy,
      worldProfile: this.profile,
      dimension: () => this.dimension(),
      memory: this.navigationMemory ??= new TripMemory(),
      verifier: this.verifier,
      now: () => performance.now(),
    }).probe(goalSet, routeSpecArg, readCtx);
  }

  navigationHost(ctx?: any) {
    const body = this, bot: any = new EventEmitter();
    bot.entity = { get position() { return body.pos; }, onGround: true };
    bot.entities = this.entities;
    bot.clearControlStates = () => {};
    bot.lookAt = () => {};
    return {
      bot,
      rawBlock: (p: any) => ({ name: this.blockAt(p), position: p }),
      sendDig: (b: any) => this.digAt(b.position, { ...ctx, direct: true }),
      useDoor: (p: any) => {
        const b = this.terrain().at(p), properties = { ...b.properties, open: true };
        this.setBlock(p, { name: b.name, properties });
        this.emit('serverBlock', { pos: p, epoch: this.epoch, state: b.name, properties });
      },
      advanceVoxel: (edge: any) => {
        this.pos = ctx.walkSummary && !this.usesNavigationEngine ? { x: edge.x, y: edge.y, z: edge.z } : offset(edge, 0.5, 0, 0.5);
        if (!ctx.walkSummary) this.walks.push({ ...this.pos });
        this.collectNearbyDrops();
      },
    };
  }

  constructor({ inventory = {}, inventorySlots, position = { x: 0, y: 64, z: 0 }, ...options }: Record<string, any> = {}) {
    super(options);
    this.pos = { ...position };
    this.floorY = Math.floor(position.y) - 1;
    this.slotLedger = new PlayerSlots();
    this.#storeSlots(normalizeSlots(inventorySlots, this.terrain().data));
    this.inventory = Object.assign(Object.create(null), this.slotLedger.totals(), inventory);
    this.voxels = new Map();
    this._tactical = new TacticalContext();
    this.voxelProps = new Map();
    this.predictions = new Map();
    this.worldDimension = 'overworld';
    this.placedStates = new Map();
    this.settledPlacements = new WeakSet();
    this.placementScopes = new WeakMap();
    this.logins = 0;
    this.connected = false;
    this.chatLines = [];
    this.slashCommands = [];
    this.placements = [];
    this.confirmations = [];
    this.walks = [];
    this.shots = [];
    this.furnaces = new Map();
    this.containers = new Map();
    this.containerMemory = new ContainerMemory({ maxEntries: 64 });
    this.expressions = [];
    this.isSleeping = false;
    this.dimensionMeta = null;
    this.food = 20;
    this.heldItem = null;
    this.armor = {};
    this.cursor = null;
    this.entities = [];
    this._nextEntityId = 1;
    this.excludedDropIds = new Set();
    this.controls = new Set();
    this.yaw = 0;
    this.pitch = 0;
    this._activeHold = null;
    this._readiness = 'ready/available';
    this.shotTracker = new ProjectileShotTracker({ epoch: this.epoch, shooterEntityId: -1 });
    this.placementMode = 'confirm';
  }

  isCellUncertain(k: any) {
    const mem = this.navigationMemory;
    return Boolean(
      this.predictions.has(k) ||
      this.verifier?.uncertainCells?.has(k) ||
      (mem?.pendingDoors?.has(k) &&
        (mem.epoch == null || mem.epoch === this.epoch) &&
        (mem.dimension == null || mem.dimension === this.dimension()))
    );
  }
  terrain() { return this.view ??= new TerrainView(this, undefined, { isCellUncertain: (k: any) => this.isCellUncertain(k) }); }
  connect(profile: any, epoch: any) { this.profile = profile; this.setEpoch(epoch); this.connected = true; this._readiness = 'ready/available'; this.logins++; }
  readinessState() { return this.connected ? (this._readiness ?? 'ready/available') : 'offline'; }
  setEpoch(epoch: any) {
    if (epoch !== this.epoch) {
      this.containerMemory?.clearEpoch?.(this.epoch);
      this._tactical = new TacticalContext();
      this.excludedDropIds.clear();
      this.predictions.clear();
      this._activeHold = null;
      this.cursor = null;
      this.shotTracker = new ProjectileShotTracker({ epoch, shooterEntityId: -1 });
    }
    super.setEpoch(epoch);
  }
  waitForSpawn() { if (!this.connected) super.waitForSpawn(); }
  releaseControlKeys() {
    this.controls.clear();
    this.activeControlKeys?.clear();
    this._activeControlKeys?.clear();
    this._activeHold = null;
    return true;
  }
  stopControls() { return this.releaseControlKeys(); }
  disconnect() {
    this.connected = false;
    this.predictions.clear();
    this.containerMemory?.clearEpoch?.();
    this._tactical = new TacticalContext();
    this._activeHold = null;
    this.cursor = null;
  }
  dimension() { return this.worldDimension; }
  workPose() { return WorldGeometry.pose({ position: this.pos }); }
  tacticalFrame() {
    if (!this.connected || this.health<=0) return null;
    const dimension=this.dimension(), now=Date.now(), terrain=this.terrain().cached();
    if (this._tactical.frame && this._tactical.frame.dimension!==dimension) this._tactical=new TacticalContext();
    const threats=this.entities.filter(e=>e.isValid!==false && isHostileEntity(e,terrain.data.entitiesByName))
      .map(({id,uuid,spawnKey,name,pos,position,height,fusing})=>({id,uuid,spawnKey,name,pos:pos??position,height,fusing}))
      .filter(e=>e.pos && distance(e.pos,this.pos)<=24);
    const revision=JSON.stringify([this.invSeq,this.pos,this.yaw,this.pitch,threats]);
    if (this._tactical.due(now,revision,220)) this._tactical.sample({
      epoch:this.epoch,dimension,now,entity:{position:this.pos,yaw:this.yaw,pitch:this.pitch,onGround:true},
      terrain,ledger:this.slotLedger,data:terrain.data,drops:this.droppedItems(6,this.pos),threatSample:{threats},revision,
    });
    return this._tactical.read(this.epoch,dimension);
  }
  bedWorks() {
    if (this.dimensionMeta && typeof this.dimensionMeta.bedWorks === 'boolean') return this.dimensionMeta.bedWorks;
    return this.worldDimension === 'overworld' || this.worldDimension === 'minecraft:overworld';
  }
  knownContainers(radius = 32, origin: any = null) {
    const base = origin ?? this.pos;
    return this.containerMemory.query(radius, base, { epoch: this.epoch, dimension: this.dimension(), includeStale: true })
      .map(rec => ({
        pos: rec.canonicalPos,
        ...(rec.partnerPos && { partnerPos: rec.partnerPos }),
        containerType: rec.containerType,
        title: rec.title,
        stale: rec.stale,
        updatedAt: rec.updatedAt,
        items: rec.slots.map((s: any, slot: any) => s ? { slot, name: s.name, count: s.count ?? 1 } : null).filter(Boolean),
      }));
  }
  express(kind: any, { entityId = null, targetPos = null }: Record<string, any> = {}) {
    if (!this.connected || this.stopLatch?.halted) return false;
    if (!['turn', 'wave', 'nod'].includes(kind)) return false;
    const ent = entityId != null ? this.entities.find(e => e.id === entityId) : null;
    const pt = ent?.pos ?? ent?.position ?? targetPos ?? null;
    if (pt && (kind === 'turn' || kind === 'wave')) {
      const dx = pt.x - this.pos.x, dz = pt.z - this.pos.z, dy = (pt.y + (ent?.eyeHeight ?? 0)) - (this.pos.y + 1.62);
      this.yaw = Math.atan2(-dx, -dz);
      this.pitch = Math.atan2(dy, Math.hypot(dx, dz));
    } else if (kind === 'nod') {
      this.pitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, (this.pitch ?? 0) + 0.25));
    }
    this.expressions.push({ kind, entityId, targetPos, at: Date.now() });
    return true;
  }

  snapshot() {
    const inventory = Object.fromEntries(Object.entries(this.inventory).filter(([, count]) => count > 0));
    const { emptySlots, slots } = this.slotSnapshot();
    const hotbar = Array.from({ length: 9 }, (_, i) => {
      const slot = 36 + i, it = slots[slot];
      return { slot, index: i, name: it?.name ?? null, count: it?.count ?? 0 };
    });
    const terrain=this.terrain();
    const inWater=Boolean(terrain.at(this.pos).isWaterVolume || isEyeSubmerged(terrain,offset(this.pos,0,1.62,0)));
    return {
      epoch: this.epoch,
      dimension: this.worldDimension,
      bedWorks: this.bedWorks(),
      isSleeping: Boolean(this.isSleeping),
      pos: { ...this.pos },
      yaw: this.yaw ?? 0,
      pitch: this.pitch ?? 0,
      onGround: true,
      oxygen: 20,
      isInWater: false,
      inWater,
      breathState: 'stable', // the fake has a full air meter
      activeReflex:snapshotActiveReflex(this.fallWaterAuthority?.arbiter?.lease,this.epoch),
      isInLava: false,
      health: 20,
      food: this.food,
      equipment: {
        hand: this.heldItem,
        offhand: this.armor['off-hand'] ?? null,
        head: this.armor.head ?? null,
        torso: this.armor.torso ?? null,
        legs: this.armor.legs ?? null,
        feet: this.armor.feet ?? null,
      },
      shieldRaised: Boolean(
        this._activeHold?.item === 'shield' &&
        (this.armor['off-hand'] === 'shield' || this.heldItem === 'shield')
      ),
      hotbar,
      loadedChunkRadius: 2,
      time: { timeOfDay: 1000, isDay: true },
      env: { dayPhase: 'day', weather: 'clear', biome: null, light: 15 },
      inventory,
      emptySlots,
      effects: [],
      potionEffects: [],
      nearby: [],
    };
  }

  #storeSlots({ storage, armor, offhand }: any) {
    this.slotLedger.slots = new Map(storage);
    if (offhand) this.slotLedger.slots.set(OFFHAND_SLOT, offhand);
    this.slotLedger.armorSlots = new Map(armor);
  }

  #syncTotals() {
    const data = this.terrain().data, { slots } = this.slotLedger, totals = this.slotLedger.totals();
    const edits = new Map([...new Set([...Object.keys(totals), ...Object.keys(this.inventory)])]
      .map(name => [name, Math.max(0, this.inventory[name] ?? 0) - (totals[name] ?? 0)]));
    for (let [name, delta] of edits) {
      if (delta >= 0) continue;
      const same = [...slots.entries()].filter(([, i]) => i.name === name);
      same.sort(([a, i], [b, j]) => Number(itemVariantKey(i) !== name) - Number(itemVariantKey(j) !== name) || b - a);
      for (const [slot, item] of same) {
        const used = Math.min(-delta, item.count);
        if (used === item.count) slots.delete(slot);
        else slots.set(slot, { ...item, count: item.count - used });
        delta += used;
        if (!delta) break;
      }
    }
    for (let [name, delta] of edits) {
      if (delta <= 0) continue;
      const maxStackSize = resolveMaxStackSize(name, data);
      for (const [slot, item] of slots) {
        if (slot > STORAGE_SLOTS_END || item.name !== name || itemVariantKey(item) !== name) continue;
        const n = Math.min(delta, Math.max(0, maxStackSize - item.count));
        if (n) slots.set(slot, { ...item, count: item.count + n });
        delta -= n;
        if (!delta) break;
      }
      for (let slot = STORAGE_SLOTS_START; delta > 0 && slot <= STORAGE_SLOTS_END; slot++) {
        if (slots.has(slot)) continue;
        const count = Math.min(delta, maxStackSize);
        slots.set(slot, { slot, name, count, maxStackSize, variantKey: name, nbt: null });
        delta -= count;
      }
    }
    this.slotLedger.seq = this.invSeq;
  }

  slotSnapshot() {
    this.#syncTotals();
    const slots = Array.from({ length: OFFHAND_SLOT + 1 }, (_, slot) => {
      const item = this.slotLedger.item(slot);
      return item ? structuredClone({ ...item, slot, seq: item.seq ?? this.invSeq }) : null;
    });
    const emptySlots = slots.slice(STORAGE_SLOTS_START, STORAGE_SLOTS_END + 1).filter(s => !s).length;
    return {
      epoch: this.epoch,
      dimension: this.dimension(),
      inventorySeq: this.invSeq,
      slots,
      emptySlots,
      windowGeneration: this.slotLedger.windowGeneration,
      windowId: this.slotLedger.current?.id ?? null,
      cursor: this.cursor ? structuredClone(this.cursor) : null,
      stale: false,
    };
  }

  #publishSlots() {
    this.slotLedger.seq = ++this.invSeq;
    this.emit('serverInventory', { epoch: this.epoch, dimension: this.dimension(), seq: this.invSeq });
  }

  #commitSlots(next: any) {
    const before = this.slotLedger.totals();
    this.#storeSlots(next);
    const after = this.slotLedger.totals();
    for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
      this.inventory[name] = (this.inventory[name] ?? 0) + (after[name] ?? 0) - (before[name] ?? 0);
    }
    this.#publishSlots();
  }

  #guardInventory(ctx: any) {
    ctx.guard?.();
    if (!this.connected) throw notSent(E.NOT_CONNECTED, 'Inventory is disconnected.', 'not_connected');
    if (ctx.epoch !== undefined && ctx.epoch !== this.epoch) throw notSent(E.EPOCH_STALE, 'Inventory epoch changed.', 'epoch_stale');
    if (ctx.signal?.aborted) throw notSent(E.INTERRUPTED, 'Inventory lease was revoked.', 'interrupted');
  }

  setContainer(pos: any, slots: any) {
    const entries = slots instanceof Map ? [...slots] : Object.entries(slots ?? {});
    const isEnder = this.terrain().at(pos).name === 'ender_chest';
    const k = isEnder ? `${this.profile}:ender_chest` : `${this.profile}:${this.dimension()}:${key(pos)}`;
    const normalized = new Map(entries.filter(([, s]) => s).map(([idx, s]) => [Number(idx), structuredClone(s)]));
    this.containers.set(k, normalized);
    if (!isEnder) {
      const maxIdx = Math.max(-1, ...normalized.keys());
      const arr = Array.from({ length: Math.max(27, maxIdx + 1) }, (_, i) => normalized.get(i) ?? null);
      const rec = this.containerMemory.recordSnapshot({
        epoch: this.epoch,
        dimension: this.dimension(),
        pos,
        containerType: this.blockAt(pos),
        slots: arr,
        updatedAt: Date.now(),
      });
      if (rec) {
        this.emit('container_observed', {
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
    }
  }

  setBlock(pos: any, block: any, props: any = null) {
    this._tactical.invalidate(cell(pos));
    const k = key(pos);
    this.placedStates.delete(k);
    this.voxels.set(k, block);
    this.containerMemory?.invalidatePos?.({ epoch: this.epoch, dimension: this.dimension(), pos });
    if (props && typeof props === 'object') this.voxelProps.set(k, { ...props });
    else this.voxelProps.delete(k);
  }
  blockProperties = (pos: any) => {
    return this.voxelProps?.get(key(pos)) ?? {};
  };
  isFullBlock(name: any) {
    return typeof name === 'string' && (['stone', 'grass_block', 'dirt', 'cobblestone', 'crafting_table', 'coal_ore'].includes(name) ||
      /_(planks|log|stem)$/.test(name));
  }
  blockAt(pos: any) {
    const k = key(pos);
    if (this.predictions.has(k)) return this.predictions.get(k);
    if (this.voxels.has(k)) return this.voxels.get(k);
    return Math.floor(pos.y) <= this.floorY ? 'stone' : 'air';
  }
  rawBlock(pos: any) {
    const k = key(pos);
    return (!this.predictions.has(k) && this.placedStates.get(k)) || this.blockAt(pos);
  }
  observedBlock(pos: any) {
    if (this.predictions.has(key(pos))) return null;
    const b = this.terrain().at(pos);
    return b.loaded ? { epoch: this.epoch, pos, state: b.isAir ? 'air' : b.name, stateId: b.stateId, properties: b.properties } : null;
  }

  nearbyEntities(radius: any, origin: any = null, username?: any) {
    const base = origin ?? this.pos;
    return this.entities.filter(e => (username === undefined || e.username === username || e.name === username) && distance(e.pos, base) <= radius);
  }
  trackPlayer(player: any) {
    const e = this.entities.find(x => isPlayerEntity(x) && (x.username ?? x.name) === player);
    const epoch = this.epoch, dim = this.worldDimension;
    return () => {
      const p = e?.pos ?? e?.position;
      return e && p && this.epoch === epoch && this.worldDimension === dim && (!e.dimension || e.dimension === dim) &&
        this.entities.includes(e) && e.isValid !== false && distance(p, this.pos) <= 64 && this.terrain().at(p).loaded ? e : null;
    };
  }
  lookAt(targetPoint: any, ctx: any) {
    ctx.guard?.();
    this.lookPoint = { ...targetPoint };
    const dx = targetPoint.x - this.pos.x, dz = targetPoint.z - this.pos.z;
    this.yaw = Math.atan2(-dx, -dz);
    this.pitch = Math.atan2(targetPoint.y - this.pos.y - 1.62, Math.hypot(dx, dz));
    return true;
  }
  droppedItems(radius: any, origin: any = null) {
    return this.nearbyEntities(radius, origin).filter(e => e.item && !this.excludedDropIds.has(e.id));
  }
  collectNearbyDrops() {
    for (const e of [...this.entities]) {
      if (e.item && !this.excludedDropIds.has(e.id) && withinPickupBox(this.pos, e.pos)) {
        this.inventory[e.item] = this.count(e.item) + (e.count ?? 1);
        this.entities.splice(this.entities.indexOf(e), 1);
        this.invSeq++;
        this.emit('drop', {
          type: 'collect',
          epoch: this.epoch,
          entityId: e.id ?? null,
          collectorEntityId: -1,
          self: true,
          item: e.item,
          count: e.count ?? 1,
          drop: e,
          inventorySeq: this.invSeq,
        });
        this.emit('serverInventory', { epoch: this.epoch, seq: this.invSeq });
      }
    }
  }

  count(block: any, lastSlot = 45) {
    if (lastSlot === OFFHAND_SLOT) return this.inventory[block] ?? 0;
    this.#syncTotals();
    return this.slotLedger.count(block, lastSlot);
  }
  chat(line: any) { this.chatLines.push(line); if (line.startsWith('/')) this.slashCommands.push(line); }
  playerChat(name: any, text: any, uuid: any) { this.emit('chat', { epoch: this.epoch, name, uuid, text }); }

  findBlocks({ origin, block, name, names: nameList, blocks, types, radius = 24, limit = 16, exposedOnly = false, yMin = -Infinity, yMax = Infinity, props = null, cluster = false }: Record<string, any>) {
    const wanted = new Set();
    const expand = (pattern: any) => {
      if (typeof pattern !== 'string' || !pattern.length) return;
      const tag = BLOCK_TAGS?.[pattern];
      if (tag) {
        for (const item of tag) wanted.add(item);
      } else {
        wanted.add(pattern);
      }
    };
    expand(block);
    expand(name);
    const list = nameList ?? blocks ?? types;
    if (list && (Array.isArray(list) || list instanceof Set)) {
      for (const n of list) expand(n);
    }
    if (!wanted.size) return [];
    const ref = origin ?? this.pos;
    const openFaceMode = exposedOnly === 'open_face';
    const isExposed = (p: any) => {
      if (!openFaceMode) {
        return [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
          .some(([dx, dy, dz]) => !this.blocksSight({ x: p.x + dx, y: p.y + dy, z: p.z + dz }));
      }
      const view = this.terrain();
      for (let f = 0; f < CARDINAL_FACES.length; f++) {
        const [axis, sign] = CARDINAL_FACES[f];
        const np = {
          x: p.x + (axis === 0 ? sign : 0),
          y: p.y + (axis === 1 ? sign : 0),
          z: p.z + (axis === 2 ? sign : 0),
        };
        if (this.isCellUncertain(key(np))) continue;
        const rawN = this.rawBlock(np);
        const nName = typeof rawN === 'string' ? rawN : rawN?.name;
        const nProps = {
          ...(typeof rawN === 'object' && rawN?.properties ? rawN.properties : {}),
          ...this.blockProperties(np),
        };
        const b = view.describe(Object.keys(nProps).length ? { name: nName, properties: nProps } : nName);
        if (!b || !b.loaded || b.fenced || b.isLava || LAVA_BLOCKS.has(b.name)) continue;
        if (b.isAir || b.isWaterVolume || WATER_VOLUME_BLOCKS.has(b.name)) return true;
        const [oppAxis, oppSign] = CARDINAL_FACES[f ^ 1];
        if (Array.isArray(b.shapes) && !faceCoversUnitSquare(b.shapes, oppAxis, oppSign)) return true;
      }
      return false;
    };
    const matchesProps = (actual: any, expected: any) => {
      if (!expected) return true;
      for (const [k, v] of Object.entries(expected)) {
        if (actual?.[k] !== v) return false;
      }
      return true;
    };
    const matches = [];
    for (const [k, raw] of this.voxels) {
      const bName = typeof raw === 'string' ? raw : raw?.name;
      if (!wanted.has(bName)) continue;
      const [x, y, z] = k.split(',').map(Number);
      if (y < yMin || y > yMax) continue;
      if (props && !matchesProps(this.blockProperties({ x, y, z }), props)) continue;
      const pos = { x, y, z }, d = distance(pos, ref);
      if (d <= radius && (!exposedOnly || isExposed(pos))) matches.push({ block: bName, pos, distance: d });
    }
    matches.sort((a, b) => a.distance - b.distance || a.pos.x - b.pos.x || a.pos.y - b.pos.y || a.pos.z - b.pos.z);
    if (!cluster) return matches.slice(0, limit);

    const byKey = new Map(matches.map(m => [key(m.pos), m]));
    const visited = new Set();
    const clusters = [];
    for (const seed of matches) {
      const sk = key(seed.pos);
      if (visited.has(sk)) continue;
      visited.add(sk);
      const queue = [seed];
      let sumX = 0, sumY = 0, sumZ = 0, minCY = Infinity, maxCY = -Infinity, sample = seed;
      for (let qi = 0; qi < queue.length; qi++) {
        const cur = queue[qi], { x, y, z } = cur.pos;
        sumX += x; sumY += y; sumZ += z;
        if (y < minCY) minCY = y;
        if (y > maxCY) maxCY = y;
        if (cur.distance < sample.distance) sample = cur;
        for (let dx = -1; dx <= 1; dx++) {
          for (let dy = -1; dy <= 1; dy++) {
            for (let dz = -1; dz <= 1; dz++) {
              if (dx === 0 && dy === 0 && dz === 0) continue;
              const nk = `${x + dx},${y + dy},${z + dz}`;
              if (visited.has(nk)) continue;
              const nb = byKey.get(nk);
              if (!nb) continue;
              visited.add(nk);
              queue.push(nb);
            }
          }
        }
      }
      const count = queue.length;
      clusters.push({
        center: { x: Number((sumX / count).toFixed(2)), y: Number((sumY / count).toFixed(2)), z: Number((sumZ / count).toFixed(2)) },
        samplePos: { ...sample.pos },
        count,
        minY: minCY,
        maxY: maxCY,
        distance: sample.distance,
        block: sample.block,
      });
    }
    clusters.sort((a, b) => a.distance - b.distance || a.samplePos.x - b.samplePos.x || a.samplePos.y - b.samplePos.y || a.samplePos.z - b.samplePos.z);
    return clusters.slice(0, limit);
  }

  findRecipes({ name, limit = 16, useTable = true }: Record<string, any> = {}, _ctx?: any) {
    const hasTable = useTable && this.findBlocks({ block: 'crafting_table', radius: 4, limit: 1 }).length > 0;
    const out = [];
    for (const [item, [cost, yieldCount, requiresTable]] of Object.entries(recipes)) {
      if (name && item !== name) continue;
      if (requiresTable && !hasTable) continue;
      out.push({ item, yield: yieldCount, requiresTable: Boolean(requiresTable), ingredients: { ...cost } });
      if (out.length >= limit) break;
    }
    return out;
  }

  inspectWindow() {
    const { epoch, slots, windowGeneration, windowId, cursor, stale } = this.slotSnapshot();
    const playerSlots = slots.map((s, slot) => (s ? {
      ...s, slot, windowSlot:playerWindowSlot(slot,STORAGE_SLOTS_START,windowId!=null),
    } : null)).filter(Boolean);
    return {
      epoch,
      windowGeneration,
      isPlayerInventory: windowId == null,
      id: windowId ?? 0,
      type: windowId != null ? 'generic_9x3' : 'player',
      title: null,
      slotCount: slots.length,
      inventoryStart: STORAGE_SLOTS_START,
      inventoryStateStale: stale,
      properties: {},
      containerSlots: [],
      playerSlots,
      craftingSlots: [],
      armorSlots: [],
      cursor,
    };
  }

  async wait({ durationMs = 0, until }: Record<string, any> = {}, ctx: Record<string, any> = {}) {
    ctx.guard?.();
    if (ctx.softYieldSignal?.aborted) {
      return { status: 'blocked', dispatch: 'notSent', reason: 'yielded_to_owner', waitedMs: 0, event: null, effects: FX.CONFIRMED };
    }
    if (!Number.isFinite(durationMs) || durationMs <= 0) {
      return { status: 'ok', waitedMs: 0, event: until ?? null, effects: FX.CONFIRMED };
    }
    const startedAt = Date.now();
    return new Promise((resolve, reject) => {
      let timer: any = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        ctx.signal?.removeEventListener?.('abort', onAbort);
        ctx.softYieldSignal?.removeEventListener?.('abort', onSoftYield);
      };
      const onAbort = () => {
        cleanup();
        reject(new ContractError(E.INTERRUPTED, 'Wait interrupted.'));
      };
      const onSoftYield = () => {
        cleanup();
        resolve({
          status: 'blocked',
          dispatch: 'notSent',
          reason: 'yielded_to_owner',
          waitedMs: Date.now() - startedAt,
          event: null,
          effects: FX.CONFIRMED,
        });
      };
      if (ctx.signal?.aborted) { onAbort(); return; }
      if (ctx.softYieldSignal?.aborted) { onSoftYield(); return; }
      ctx.signal?.addEventListener?.('abort', onAbort, { once: true });
      ctx.softYieldSignal?.addEventListener?.('abort', onSoftYield, { once: true });
      timer = setTimeout(() => {
        cleanup();
        try { ctx.guard?.(); } catch (err) { reject(err); return; }
        resolve({ status: 'ok', waitedMs: Date.now() - startedAt, event: until ?? null, effects: FX.CONFIRMED });
      }, durationMs);
      timer.unref?.();
    });
  }

  look(args: Record<string, any> = {}, ctx: Record<string, any> = {}) {
    ctx.guard?.();
    if (args.to) this.lookAt(args.to, ctx);
    else if (args.entityId != null) {
      const e = this.entities.find(x => x.id === args.entityId);
      if (!e || e.isValid === false) return blocked('target_changed');
      this.lookAt(offset(e.pos, 0, e.eyeHeight ?? 1.5, 0), ctx);
    } else {
      this.yaw = args.yaw;
      this.pitch = args.pitch;
    }
    return { status: 'ok', yaw: this.yaw, pitch: this.pitch, effects: FX.CONFIRMED };
  }

  control({ action, active = true, durationMs = 250 }: Record<string, any> = {}, ctx: Record<string, any> = {}) {
    ctx.guard?.();
    if (action === 'dismount') return { status: 'ok', dismounted: false, alreadyDismounted: true, effects: FX.CONFIRMED };
    if (active && durationMs === 0) this.controls.add(action);
    else this.controls.delete(action);
    return { status: 'ok', action, active, durationMs: active ? durationMs : 0, effects: FX.CONFIRMED };
  }

  async move(args: Record<string, any> = {}, ctx: Record<string, any> = {}) {
    ctx.guard();
    const startPos = { ...this.pos };
    const hazard = ctx.isReflex && ctx.reflexHazard;
    const route = hazard ? 'safe' : args.route ?? 'wilderness';
    const spec = route === 'safe'
      ? {
          mode: 'safe', maxBreak: hazard ? 0 : args.maxBreak ?? 0, maxPlace: hazard ? 0 : args.maxPlace ?? 0,
          ...(args.allowParkour !== undefined && { allowParkour: args.allowParkour }),
          ...(args.allowLongParkour !== undefined && { allowLongParkour: args.allowLongParkour }),
        }
      : {
          ...routeSpec('wilderness'),
          maxBreak: args.maxBreak ?? 6,
          maxPlace: args.maxPlace ?? 4,
          ...(args.allowParkour !== undefined && { allowParkour: args.allowParkour }),
          ...(args.allowLongParkour !== undefined && { allowLongParkour: args.allowLongParkour }),
          ...(args.allowBridge !== undefined && { allowBridge: args.allowBridge }),
          ...(args.allowPillar !== undefined && { allowPillar: args.allowPillar }),
        };
    let goal;
    if (args.work) goal = Goals.work(args.work, route);
    else if (args.to) goal = Goals.within(args.to, args.range ?? 1.5);
    else if (args.near) {
      const t = this.terrain(), b = t.at(args.near), nearRange = args.range ?? 3;
      const hasExposed = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].some(([dx, dy, dz]) => {
        const adj = t.at(offset(args.near, dx, dy, dz));
        return !adj.loaded || !adj.isFullBlock;
      });
      if (b?.loaded && !b.isAir && !b.isWaterVolume && !b.isLava) {
        const fg = hasExposed ? Goals.reachFace([args.near], 'use', t, { reach: nearRange }) : null;
        goal = fg && fg.faceAnchors?.(t).length > 0 ? fg : Goals.within(args.near, nearRange);
      } else if (b?.loaded && (b.isAir || b.isWaterVolume || b.isLava)) {
        const pg = Goals.reachFace([args.near], 'place', t, { reach: nearRange });
        goal = pg.faceAnchors?.(t).length > 0 ? pg : Goals.within(args.near, nearRange);
      } else {
        goal = Goals.within(args.near, nearRange);
      }
    }
    else if (args.entityId != null) {
      const eid = args.entityId;
      const target = this.entities.find(e => e.id === eid && e.isValid !== false);
      if (!target) {
        return {
          status: 'blocked',
          reached: false,
          pos: { ...this.pos },
          distance: null,
          edits: { broken: 0, placed: 0 },
          effects: FX.CONFIRMED,
          dispatch: 'notSent',
          wholeCallNotSent: true,
          reason: 'target_missing',
        };
      }
      goal = Goals.entityBand(
        () => this.entities.find(e => e.id === eid && e.isValid !== false) ?? null,
        this.terrain(),
        { min: 0, max: Math.max(0.5, args.range ?? 1.5), visible: false, combat: Boolean(args.combat) }
      );
    } else if (args.surface) {
      goal = Goals.surface(args.surface);
    } else if (args.level) {
      goal = Goals.level(args.level);
    } else if (args.overland) {
      goal = Goals.overland(args.overland);
    } else if (args.awayFrom) {
      const targetId = ctx?.targetId ?? args.targetId ?? null;
      const target = (targetId != null && this.entities.find(e => e.id === targetId && e.isValid !== false)) ||
        this.entities.find(e => e.isValid !== false && distance(e.pos ?? e.position, args.awayFrom) <= 2.5) ||
        null;
      goal = Goals.retreatFrom(() => (target && target.isValid !== false ? (target.pos ?? target.position) : args.awayFrom), args.distance ?? 8);
    } else {
      throw notSent(E.BAD_ARGUMENT, 'Move requires one of { to, near, entityId, awayFrom, work, surface, level, overland }.', 'bad_argument');
    }
    const r: Record<string, any> = await this.navigate(Goals.withLeash(goal, args.leash ?? ctx.leash), spec, { ...ctx, timeoutMs: args.timeoutMs ?? 30_000 });
    this.walks.push(cell(r.pos ?? this.pos));
    const meta = {
      ...(r.diagnosis !== undefined && { diagnosis: r.diagnosis }),
      ...(r.frontier !== undefined && { frontier: r.frontier }),
      ...(r.retryOn !== undefined && { retryOn: r.retryOn }),
      ...(args.work && { selected: r.reached ? r.selected : null, coveredIds: r.coveredIds ?? [] }),
    };
    if (!r.reached) {
      const hadEdits = Boolean(r.edits?.broken || r.edits?.placed || r.edits?.opened);
      const hadMotion = Boolean(r.pos && distance(startPos, r.pos) >= 0.05);
      const wrotePhysically = Boolean(hadEdits || r.pendingWrite);
      const dispatched = Boolean(wrotePhysically || hadMotion || (r.inputsSent ?? 0) > 0);
      const dispatch = dispatched ? 'sent' : 'notSent';
      const effects = (!wrotePhysically && !hadMotion)
        ? FX.CONFIRMED
        : (r.effects ?? (hadEdits ? FX.PARTIAL : FX.CONFIRMED));
      return {
        status: hadEdits ? 'partial' : 'blocked',
        reached: false,
        pos: r.pos ?? { ...this.pos },
        distance: r.distance ?? null,
        edits: r.edits ?? { broken: 0, placed: 0 },
        effects,
        dispatch,
        ...(dispatch === 'notSent' && { wholeCallNotSent: true }),
        reason: r.reason ?? 'no_path',
        ...meta,
      };
    }
    const reachedDispatched = Boolean(
      (r.pos && distance(startPos, r.pos) >= 0.05) ||
      r.edits?.broken ||
      r.edits?.placed ||
      r.edits?.opened ||
      (r.inputsSent ?? 0) > 0
    );
    return {
      status: 'ok',
      reached: true,
      pos: r.pos ?? { ...this.pos },
      distance: r.distance ?? 0,
      edits: r.edits ?? { broken: 0, placed: 0 },
      effects: r.effects ?? FX.CONFIRMED,
      dispatch: reachedDispatched ? 'sent' : 'notSent',
      ...meta,
    };
  }

  preparePlacement(packet: any, ctx: any) {
    ctx.guard();
    const spec = placeSpec(packet), footprint = placeFootprint(packet);
    if (!spec && !footprint) return;
    const { pos, pose } = packet;
    const geometry = new WorldGeometry(this.terrain());
    const hit = geometry.ready('place', this.workPose(), pos, {
      ...packet,
      placementSpec: spec,
      footprint,
      ...(pose?.normal && pose?.point && { witness: pose }),
    });
    if (!hit) throw notSent(E.NO_PLACEMENT_POSE, 'No visible support for the placement footprint.', 'no_stance');
    this.lookAt(hit.point, ctx);
    const yaw = packet.yawHint ?? hit.yawHint ?? spec?.yawHint, pitch = packet.pitchHint ?? hit.pitchHint ?? spec?.pitchHint;
    if (Number.isFinite(yaw)) this.yaw = yaw;
    if (Number.isFinite(pitch)) this.pitch = pitch;
  }

  #placementCells(packet: any) {
    const { pos, block, pose } = packet, t = this.terrain(), support = pose?.support;
    const axis = support && ['x', 'y', 'z'].find(k => support[k] !== pos[k]);
    const torch = block === 'torch' || block === 'soul_torch';
    const state = torch && support?.y === pos.y ? block.replace('torch', 'wall_torch') : block;
    const inferred: Record<string, any> = axis && t.data.blocksByName[block]?.states?.some((s: any) => s.name === 'axis') ? { axis } : {};
    if (torch && support?.y === pos.y) {
      inferred.facing = ({ x: pos.x > support.x ? 'east' : 'west', z: pos.z > support.z ? 'south' : 'north' } as Record<string, string>)[axis];
    }
    const footprint = placeFootprint(packet);
    if (!footprint) return [{ pos, state: t.describe({ name: state, properties: inferred }) }];
    const coords = new Set(footprint.map((part: any) => key(part.pos)));
    if (!coords.has(key(pos)) || coords.size !== footprint.length) {
      throw notSent(E.BAD_ARGUMENT, 'The footprint must include distinct cells and its anchor.', 'invalid_footprint');
    }
    return footprint.map((part: any) => {
      const name = part.expectedStates.includes(state) ? state : part.expectedStates[0];
      const wanted = t.describe({ name, properties: { ...inferred, ...part.expectedProps } });
      const ids = part.allowedStateIds && [...part.allowedStateIds];
      const fits = (b: any) => part.expectedStates.includes(b.name) && Object.entries(part.expectedProps ?? {}).every(([k, v]) => b.properties[k] === v);
      const chosen = (!ids || ids.includes(wanted.stateId)) && fits(wanted) ? wanted
        : ids?.map((stateId: any) => t.describe({ stateId })).find(fits);
      if (!chosen?.loaded) throw notSent(E.BAD_ARGUMENT, 'No valid fixture state for the requested footprint.', 'invalid_footprint');
      return { pos: part.pos, state: chosen };
    });
  }

  sendPlacement(packet: any, ctx: any) {
    this.#guardInventory(ctx);
    const dimension = this.dimension();
    if (packet.epoch !== this.epoch || packet.dimension != null && packet.dimension !== dimension) {
      throw notSent(E.EPOCH_STALE, 'Placement belongs to another world scope.', 'epoch_stale');
    }
    const cells = this.#placementCells(packet);
    if (placeFootprint(packet)) {
      for (const { pos, state } of cells) {
        this.authorize('place', pos);
        if (occupiedByEntity(this, pos, { stateId: state.stateId })) {
          throw notSent(E.BODY_BUSY, 'An entity occupies the placement footprint.', 'occupied_by_entity');
        }
      }
    }
    this.placementScopes.set(packet, { dimension, cells });
    this.placements.push(packet);
    for (const { pos } of cells) this.predictions.set(key(pos), packet.block);
    this.emit('placementSent', packet);
    if (this.placementMode !== 'hold') this.receivePlacement(packet, this.placementMode === 'confirm');
  }

  receivePlacement(packet: any, accepted: any) {
    const { epoch, pos, block } = packet;
    const dispatch = this.placementScopes.get(packet), dimension = dispatch?.dimension ?? packet.dimension ?? this.dimension();
    if (epoch !== this.epoch || !this.connected || dimension !== this.dimension()) return;
    const cells = dispatch?.cells ?? this.#placementCells(packet);
    for (const { pos: p } of cells) this.predictions.delete(key(p));
    if (accepted && !this.settledPlacements.has(packet)) {
      this.settledPlacements.add(packet);
      for (const { pos: p, state } of cells) {
        this.setBlock(p, state.name);
        this.placedStates.set(key(p), state);
      }
      const itemName = placeSpec(packet)?.expectedItem ?? block;
      if (this.count(itemName) > 0) this.inventory[itemName]--;
      this.confirmations.push(packet);
      if (packet.pose?.jumping && sameCell(this.pos, pos)) this.pos = offset(this.pos, 0, 1, 0);
      this.#publishSlots();
    }
    const air = this.terrain().describe('air');
    for (const { pos: p, state: wanted } of cells) {
      const state = accepted ? wanted : air;
      this.emit('serverBlock', { epoch, dimension, pos: p, state: state.name, stateId: state.stateId, properties: state.properties });
    }
  }

  equipItem({ item, slot, destination }: any, ctx: any) {
    ctx.guard();
    const normDest = destination === 'offhand' ? 'off-hand' : destination;
    const targetName = slot != null ? (this.slotSnapshot().slots[slot]?.name ?? null) : item;
    const dest = normDest ?? (targetName?.endsWith('_helmet') ? 'head'
      : targetName?.endsWith('_chestplate') ? 'torso'
      : targetName?.endsWith('_leggings') ? 'legs'
      : targetName?.endsWith('_boots') ? 'feet'
      : targetName === 'shield' ? 'off-hand'
      : 'hand');
    if (!targetName || (item && targetName !== item) || this.count(targetName) < 1) {
      return { status: 'blocked', item: item ?? null, destination: dest, equipped: false, effects: FX.CONFIRMED, dispatch: 'notSent', reason: 'missing_item' };
    }
    if (dest === 'hand') this.heldItem = targetName;
    else this.armor[dest] = targetName;
    return { status: 'ok', item: targetName, destination: dest, equipped: true, effects: FX.CONFIRMED };
  }

  #checkUseCells(cells: any) {
    const dimension = this.dimension();
    for (const pos of cells) {
      const verdict = this.blockPolicy.checkUse({
        worldProfile: this.profile,
        dimension,
        pos,
        bufferRadius: 1,
      });
      if (!verdict.allowed) {
        return blocked(verdict.code === E.PROTECTED_REGION ? 'protected_region' : 'policy_denied', {
          confirmed: false,
          pos,
          message: verdict.reason,
        });
      }
    }
    return null;
  }

  #writeSlotInNorm(next: any, slotIdx: any, item: any) {
    const entry = item ? { ...item, slot: slotIdx } : null;
    if (slotIdx >= STORAGE_SLOTS_START && slotIdx <= STORAGE_SLOTS_END) {
      if (entry) next.storage.set(slotIdx, entry);
      else next.storage.delete(slotIdx);
    } else if (slotIdx >= 5 && slotIdx <= 8) {
      if (entry) next.armor.set(slotIdx, entry);
      else next.armor.delete(slotIdx);
    } else if (slotIdx === OFFHAND_SLOT) {
      next.offhand = entry;
      this.armor['off-hand'] = entry?.name ?? null;
    } else if (slotIdx >= 0 && slotIdx <= 4) {
      if (entry) this.slotLedger.craftingSlots.set(slotIdx, entry);
      else this.slotLedger.craftingSlots.delete(slotIdx);
    }
  }

  #resolveRangedWeaponItem(hand = 'main', heldName = null) {
    const slots = this.slotSnapshot().slots;
    if (hand === 'off') return slots[OFFHAND_SLOT] ?? null;
    if (heldName) {
      return slots.find((s, idx) => s && s.name === heldName && idx !== OFFHAND_SLOT) ?? null;
    }
    return slots.find((s, idx) => s && (s.name === 'bow' || s.name === 'crossbow') && idx !== OFFHAND_SLOT)
      ?? slots.find(s => s && s.name === 'crossbow')
      ?? null;
  }

  #findProjectileAmmo(weaponName: any, weaponItem = null) {
    if (weaponName === 'crossbow' && isCrossbowLoaded(weaponItem)) return { loadedCrossbow: true, ammoName: null };
    for (const arrowName of ARROW_ITEM_NAMES) {
      if (this.count(arrowName) > 0) return { loadedCrossbow: false, ammoName: arrowName };
    }
    if (weaponName === 'crossbow') {
      const off = this.slotSnapshot().slots[OFFHAND_SLOT];
      if (off?.name === 'firework_rocket' && (off.count ?? 0) > 0) {
        return { loadedCrossbow: false, ammoName: 'firework_rocket' };
      }
    }
    return null;
  }

  #fireProjectile({ hand = 'main', weaponName, weaponItem = null, aim = {}, chargeTicks = 20 }: Record<string, any>) {
    if (weaponName !== 'bow' && weaponName !== 'crossbow') {
      return blocked('fire_requires_bow_or_crossbow', { confirmed: false });
    }
    if (hand === 'off' && weaponName === 'bow') {
      return blocked('offhand_bow_unsupported', { confirmed: false });
    }
    const ammo = this.#findProjectileAmmo(weaponName, weaponItem);
    if (!ammo) return blocked('missing_ammo', { confirmed: false });

    const aimEntityId = aim?.entityId ?? null;
    let ent = null;
    if (aimEntityId != null) {
      ent = this.entities.find(e => e.id === aimEntityId && e.isValid !== false) ?? null;
      if (!ent) return blocked('target_changed', { confirmed: false });
      if (isPlayerEntity(ent)) {
        throw new ContractError(E.POLICY_DENIED, 'Players are never valid projectile targets.', {
          details: { reason: 'player_target' },
        });
      }
    }
    const eyePos = { x: this.pos.x, y: this.pos.y + 1.62, z: this.pos.z };
    const fallbackDist = 12;
    const rawYaw = this.yaw ?? 0;
    const rawPitch = this.pitch ?? 0;
    const targetPos = ent?.pos ?? aim?.point ?? aim?.pos ?? {
      x: eyePos.x - Math.sin(rawYaw) * Math.cos(rawPitch) * fallbackDist,
      y: eyePos.y + Math.sin(rawPitch) * fallbackDist - 1.0,
      z: eyePos.z - Math.cos(rawYaw) * Math.cos(rawPitch) * fallbackDist,
    };

    const aimSol = solveBallisticAim({
      eyePos,
      targetPos,
      targetVelocity: ent?.velocity ?? null,
      targetWidth: ent?.width ?? 0.6,
      targetHeight: ent?.height ?? 1.8,
      targetOnGround: ent?.onGround ?? true,
      weaponName,
      chargeTicks: weaponName === 'bow' ? chargeTicks : undefined,
      terrain: this.terrain(),
      players: collectOtherPlayers(this.entities),
      multishot: hasMultishotEnchant(weaponItem),
    });
    if (aimSol.blockedByPlayer) {
      throw new ContractError(E.POLICY_DENIED, 'Projectile trajectory passes through another player.', {
        details: { reason: 'friendly_player_in_arc', blockedPlayerIds: aimSol.blockedPlayerIds },
      });
    }
    if (aimSol.obstructed) {
      return blocked('line_of_fire_blocked', { confirmed: false, obstructedAt: aimSol.obstructedAt ?? null });
    }

    this.yaw = aimSol.yaw;
    this.pitch = aimSol.pitch;
    this.lookPoint = { ...(aimSol.leadAimPoint ?? targetPos) };
    this._activeHold = null;

    if (!ammo.loadedCrossbow && ammo.ammoName) {
      this.inventory[ammo.ammoName] = Math.max(0, (this.inventory[ammo.ammoName] ?? 0) - 1);
      this.#publishSlots();
    }

    const shot = this.shotTracker.recordShot({
      epoch: this.epoch,
      weaponName,
      aim: {
        yaw: aimSol.yaw,
        pitch: aimSol.pitch,
        speed: aimSol.speed,
        flightTicks: aimSol.flightTicks,
        impactPoint: aimSol.impactPoint,
      },
      targetId: ent?.id ?? null,
      targetUuid: ent?.uuid ?? null,
    });
    this.shots.push({
      shotId: shot.shotId,
      epoch: this.epoch,
      weapon: weaponName,
      ammo: ammo.ammoName,
      targetId: ent?.id ?? null,
      aim: { yaw: aimSol.yaw, pitch: aimSol.pitch, flightTicks: aimSol.flightTicks, impactPoint: aimSol.impactPoint },
    });

    return {
      status: 'ok',
      dispatch: 'sent',
      confirmed: true,
      fired: true,
      weapon: weaponName,
      aim: {
        yaw: aimSol.yaw,
        pitch: aimSol.pitch,
        flightTicks: aimSol.flightTicks,
        impactPoint: aimSol.impactPoint,
      },
      shotId: shot.shotId,
      effects: FX.CONFIRMED,
      observed: {},
      missingEvidence: [],
      fencedCells: [],
    };
  }

  async use(args: Record<string, any> = {}, ctx: Record<string, any> = {}) {
    ctx.guard();
    const hand = args.hand ?? 'main';
    const heldName = hand === 'off'
      ? (this.armor['off-hand'] ?? this.slotSnapshot().slots[OFFHAND_SLOT]?.name ?? null)
      : this.heldItem;
    if (args.held !== undefined && heldName !== args.held) {
      return blocked('held_item_mismatch', { confirmed: false });
    }
    if (args.via === 'held') {
      const gesture = args.gesture ?? 'tap';
      if (gesture === 'hold' && (args.holdMs ?? 0) === 0) {
        const guardCell = args.aim?.pos ?? cell(this.pos);
        const denied = this.#checkUseCells([guardCell]);
        if (denied) return denied;
        this._activeHold = { hand, item: heldName };
        return { status: 'ok', dispatch: 'sent', confirmed: true, effects: FX.CONFIRMED, observed: {}, missingEvidence: [], fencedCells: [] };
      }
      if (gesture === 'release' || gesture === 'cancel') {
        this._activeHold = null;
        return { status: 'ok', dispatch: 'sent', confirmed: true, effects: FX.CONFIRMED, observed: {}, missingEvidence: [], fencedCells: [] };
      }
      if (gesture === 'fire') {
        const weaponItem = this.#resolveRangedWeaponItem(hand, heldName);
        return this.#fireProjectile({ hand, weaponName: heldName, weaponItem, aim: args.aim ?? {} });
      }
      const targetCell = args.aim?.fluidSource ?? args.aim?.pos ?? (args.aim?.point ? cell(args.aim.point) : null);
      if (gesture === 'hold') {
        const denied = this.#checkUseCells([targetCell ?? cell(this.pos)]);
        if (denied) return denied;
      } else if (targetCell) {
        const authCells = [targetCell];
        if (args.aim?.normal && (heldName === 'water_bucket' || heldName === 'lava_bucket') && this.terrain().at(targetCell).isFullBlock) {
          const pourCell = offset(targetCell, args.aim.normal.x, args.aim.normal.y, args.aim.normal.z);
          if (!sameCell(pourCell, targetCell)) authCells.push(pourCell);
        }
        const denied = this.#checkUseCells(authCells);
        if (denied) return denied;
      } else if (heldName === 'bucket' || heldName === 'water_bucket' || heldName === 'lava_bucket') {
        return blocked('missing_target', { confirmed: false });
      }
      const resolvedHeld = args.held ?? heldName;
      if (resolvedHeld && EDIBLE_FIXTURE_FOODS.has(resolvedHeld) && this.count(resolvedHeld) > 0 && this.food < 20) {
        this.inventory[resolvedHeld]--;
        this.food = Math.min(20, this.food + 4);
        this.#publishSlots();
      }
      return { status: 'ok', dispatch: 'sent', confirmed: true, effects: FX.CONFIRMED, observed: {}, missingEvidence: [], fencedCells: [] };
    }
    if (args.via === 'block') {
      const pos = args.aim.pos;
      const liveCell = this.terrain().at(pos);
      if (
        isTransformToolItem(heldName) &&
        !args.want?.window &&
        (args.want?.block || resolveToolTransformSpec(heldName, liveCell.name, null))
      ) {
        const useDenied = this.#checkUseCells([pos]);
        if (useDenied) return useDenied;
        if (!liveCell.loaded) throw notSent(E.NO_PATH, 'Target chunk is not loaded.', 'unloaded');
        const transformSpec = resolveToolTransformSpec(heldName, liveCell.name, args.want?.block ?? null);
        if (args.want?.block && !transformSpec) {
          return blocked('unsupported_face', { confirmed: false, pos });
        }
        if (transformSpec?.requiresEmptyAbove) {
          const above = this.terrain().at(offset(pos, 0, 1, 0));
          if (above.loaded && !above.isAir && !above.isReplaceable) {
            return blocked('unsupported_face', { confirmed: false, pos });
          }
        }
        const writeVerdict = this.blockPolicy.checkWrite({
          action: 'place',
          worldProfile: this.profile,
          dimension: this.dimension(),
          pos,
          allowOverwrite: true,
          isTargetEmpty: liveCell.isReplaceable ?? liveCell.isAir,
        });
        if (!writeVerdict.allowed) {
          return blocked(writeVerdict.code === E.PROTECTED_REGION ? 'protected_region' : 'policy_denied', {
            confirmed: false,
            pos,
            message: writeVerdict.reason,
          });
        }
        if (transformSpec) {
          const nextName = transformSpec.expectedBlock;
          const nextProps = {
            ...(liveCell.properties ?? {}),
            ...(transformSpec.expectedProps ?? {}),
            ...(args.want?.props ?? {}),
          };
          this.setBlock(pos, { name: nextName, properties: nextProps });
          this.emit('serverBlock', { epoch: this.epoch, pos, state: nextName, properties: nextProps });
          return {
            status: 'ok',
            dispatch: 'sent',
            confirmed: true,
            pos,
            block: nextName,
            effects: FX.CONFIRMED,
            observed: {},
            missingEvidence: [],
            fencedCells: [],
          };
        }
      }
      if (args.want?.block) {
        const target = args.aim.normal
          ? offset(pos, args.aim.normal.x, args.aim.normal.y, args.aim.normal.z)
          : pos;
        const block = args.want.block;
        const before = this.count(block);
        const packet = {
          epoch: this.epoch,
          dimension: this.dimension(),
          pos: target,
          block,
          pose: { support: pos, normal: args.aim.normal ?? { x: 0, y: 1, z: 0 } },
        };
        const checkPlacementWrite = () => {
          const tCell = this.terrain().at(target);
          if (!tCell.loaded) throw notSent(E.NO_PATH, 'Target chunk is not loaded.', 'unloaded');
          const writeVerdict = this.blockPolicy.checkWrite({
            action: 'place',
            worldProfile: this.profile,
            dimension: this.dimension(),
            pos: target,
            isTargetEmpty: tCell.isReplaceable ?? tCell.isAir,
          });
          if (!writeVerdict.allowed) {
            throw notSent(
              writeVerdict.code,
              writeVerdict.reason,
              writeVerdict.code === E.PROTECTED_REGION ? 'protected_region' : 'policy_denied'
            );
          }
        };
        const useDenied = this.#checkUseCells(sameCell(pos, target) ? [target] : [pos, target]);
        if (useDenied) return useDenied;
        try {
          checkPlacementWrite();
          await this.verifier.place(
            {
              epoch: this.epoch,
              dimension: this.dimension(),
              pos: target,
              expectedState: block,
              ...(before > 0 ? { before, startSeq: this.invSeq } : {}),
              signal: ctx.signal,
              beforeSend: () => {
                const liveUseDenied = this.#checkUseCells(sameCell(pos, target) ? [target] : [pos, target]);
                if (liveUseDenied) {
                  throw notSent(
                    liveUseDenied.reason === 'protected_region' ? E.PROTECTED_REGION : E.POLICY_DENIED,
                    liveUseDenied.message ?? 'Placement use denied by policy.',
                    liveUseDenied.reason
                  );
                }
                checkPlacementWrite();
              },
            },
            () => this.sendPlacement(packet, ctx),
          );
        } catch (err: any) {
          if (err?.details?.dispatch === 'notSent' && (err.code === E.PROTECTED_REGION || err.code === E.POLICY_DENIED)) {
            return blocked(err.code === E.PROTECTED_REGION ? 'protected_region' : 'policy_denied', {
              confirmed: false,
              pos: target,
              message: err.message,
            });
          }
          throw err;
        }
        return { status: 'ok', dispatch: 'sent', confirmed: true, effects: FX.CONFIRMED, observed: {}, missingEvidence: [], fencedCells: [] };
      }
      const denied = this.#checkUseCells([pos]);
      if (denied) return denied;
      const live = this.terrain().at(pos);
      if (heldName && this.terrain().data?.blocksByName?.[heldName] && (args.posture === 'sneak' || (!args.want?.window && !args.want?.props))) {
        const normal = args.aim?.normal ?? (live.isReplaceable ?? live.isAir ? null : (new WorldGeometry(this.terrain()).hit('use', this.workPose(), pos)?.normal ?? { x: 0, y: 1, z: 0 }));
        const placeCell = normal ? offset(pos, normal.x, normal.y, normal.z) : pos;
        if (!sameCell(placeCell, pos)) {
          const placeUseDenied = this.#checkUseCells([placeCell]);
          if (placeUseDenied) return placeUseDenied;
        }
        const placeTarget = this.terrain().at(placeCell);
        if (!placeTarget.loaded) throw notSent(E.NO_PATH, 'Target chunk is not loaded.', 'unloaded');
        const writeVerdict = this.blockPolicy.checkWrite({
          action: 'place',
          worldProfile: this.profile,
          dimension: this.dimension(),
          pos: placeCell,
          isTargetEmpty: placeTarget.isReplaceable ?? placeTarget.isAir,
        });
        if (!writeVerdict.allowed) {
          return blocked(writeVerdict.code === E.PROTECTED_REGION ? 'protected_region' : 'policy_denied', {
            confirmed: false,
            pos: placeCell,
            message: writeVerdict.reason,
          });
        }
      }
      if (args.want?.props) {
        const props = { ...live.properties, ...args.want.props };
        this.setBlock(pos, { name: live.name, properties: props });
        this.emit('serverBlock', { epoch: this.epoch, pos, state: live.name, properties: props });
      }
      return { status: 'ok', dispatch: 'sent', confirmed: true, effects: FX.CONFIRMED, observed: {}, missingEvidence: [], fencedCells: [] };
    }
    const entity = this.entities.find(e => e.id === args.aim?.entityId && e.isValid !== false);
    if (!entity) return blocked('target_changed', { confirmed: false });
    if (isPlayerEntity(entity)) return blocked('player_protected', { confirmed: false });
    if (isNonInteractableEntity(entity)) return blocked('entity_not_interactable', { confirmed: false });
    const entityPos = entity.pos ?? entity.position;
    if (entityPos) {
      const denied = this.#checkUseCells([cell(entityPos)]);
      if (denied) return denied;
    }
    return { status: 'ok', dispatch: 'sent', confirmed: true, effects: FX.CONFIRMED, observed: {}, missingEvidence: [], fencedCells: [] };
  }

  drop({ slot, item, count, toPlayer, auto = false, stepAway = false, allowKeepItem = false, selfClearingThrow, keepItems, avoidHeading }: Record<string, any> = {}, ctx: Record<string, any> = {}) {
    this.#guardInventory(ctx);
    if (toPlayer != null && stepAway === true) {
      throw notSent(E.BAD_ARGUMENT, 'Params "toPlayer" and "stepAway: true" cannot be combined.', 'bad_argument');
    }
    const isAuto = auto === true;
    if (count !== undefined || !isAuto) {
      const checkCount = count ?? 1;
      if (!Number.isSafeInteger(checkCount) || checkCount < 1 || checkCount > 64) {
        throw notSent(E.BAD_ARGUMENT, 'Drop count must be integer 1..64.', 'bad_argument');
      }
    }
    if (!isAuto && slot == null && typeof item !== 'string') {
      throw notSent(E.BAD_ARGUMENT, 'Drop requires slot or item name.', 'bad_argument');
    }

    const { slots } = this.slotSnapshot();
    const terrain = this.terrain();
    let resolvedSlot = slot;
    let resolvedCount = count ?? 1;
    let stepAwayPos: any = null;
    let resolvedSelfClearing = Boolean(selfClearingThrow);

    let dropPlan: Array<{ slot: number; stack: any; count: number }> = [];
    if (isAuto) {
      const plan = planRoomClear({
        ledger: slots,
        terrain,
        pos: this.pos,
        allowAutoDrop: ctx.allowAutoDrop,
        keepItems: [...(ctx.keepItems??[]),...(keepItems??[])],
        data: terrain.data,
        requireCorridor: toPlayer == null,
        requireStepAway: stepAway === true,
        avoidHeading:avoidHeading??ctx.avoidHeading??ctx.workHeading??
          (stepAway ? {x:-Math.sin(this.yaw),z:-Math.cos(this.yaw)} : null),
      });
      if (!plan.ok) return blocked(plan.reason);
      if (count !== undefined && count !== plan.count) return blocked('auto_drop_must_free_slot');
      resolvedSlot = plan.slot;
      resolvedCount = plan.count;
      stepAwayPos = plan.stepAwayPos ?? null;
      resolvedSelfClearing = Boolean(selfClearingThrow ?? plan.selfClearingThrow);
      if (toPlayer == null && stepAway === true && !stepAwayPos && !resolvedSelfClearing) {
        return blocked('no_step_away_exit');
      }
      const autoStack = slots[resolvedSlot];
      if (!autoStack || (item && autoStack.name !== item) || autoStack.count < resolvedCount) return blocked('missing_item');
      dropPlan = [{ slot: resolvedSlot, stack: autoStack, count: resolvedCount }];
    } else if (resolvedSlot == null) {
      const matching: Array<{ slot: number; stack: any }> = [];
      let total = 0;
      for (let i = STORAGE_SLOTS_START; i <= STORAGE_SLOTS_END; i++) {
        const st = slots[i];
        if (st && st.name === item && st.count > 0) {
          matching.push({ slot: i, stack: st });
          total += st.count;
        }
      }
      if (total < resolvedCount || matching.length === 0) return blocked('missing_item');
      const exactOrLarger = matching
        .filter((m) => m.stack.count >= resolvedCount)
        .sort((a, b) => a.stack.count - b.stack.count || a.slot - b.slot);
      if (exactOrLarger.length > 0) {
        const chosen = exactOrLarger[0];
        resolvedSlot = chosen.slot;
        dropPlan = [{ slot: chosen.slot, stack: chosen.stack, count: resolvedCount }];
      } else {
        let rem = resolvedCount;
        for (const m of [...matching].sort((a, b) => a.stack.count - b.stack.count || a.slot - b.slot)) {
          if (rem <= 0) break;
          const take = Math.min(m.stack.count, rem);
          dropPlan.push({ slot: m.slot, stack: m.stack, count: take });
          rem -= take;
        }
        resolvedSlot = dropPlan[0].slot;
      }
    } else {
      if (resolvedSlot < STORAGE_SLOTS_START || resolvedSlot > STORAGE_SLOTS_END) return blocked('missing_item');
      const explicitStack = slots[resolvedSlot];
      if (!explicitStack || (item && explicitStack.name !== item) || explicitStack.count < resolvedCount) return blocked('missing_item');
      dropPlan = [{ slot: resolvedSlot, stack: explicitStack, count: resolvedCount }];
    }

    const stack = dropPlan[0].stack;
    if (allowKeepItem !== true && Array.isArray(ctx.keepItems) && ctx.keepItems.includes(stack.name)) {
      return blocked('keep_item_protected');
    }
    if (toPlayer != null) {
      const track = this.trackPlayer(toPlayer);
      const target = typeof track === 'function' ? track() : track;
      if (!target) return blocked('player_not_visible');
      const targetPos = target.pos ?? target.position;
      if (targetPos) this.lookAt(offset(targetPos, 0, target.eyeHeight ?? 1.5, 0), ctx);
    } else if (!isAuto && stepAway === true) {
      const corridor = planDiscardCorridor(terrain, this.pos);
      stepAwayPos = corridor?.stepAwayPos ?? null;
      resolvedSelfClearing = Boolean(selfClearingThrow ?? corridor?.selfClearingThrow);
      if (!stepAwayPos && !resolvedSelfClearing) return blocked('no_step_away_exit');
    }

    const next = normalizeSlots(slots, terrain.data);
    const entityIds: number[] = [];
    let firstDrop: any = null;
    for (const entry of dropPlan) {
      if (entry.stack.count === entry.count) next.storage.delete(entry.slot);
      else next.storage.set(entry.slot, { ...entry.stack, count: entry.stack.count - entry.count });
      const entityId = this._allocEntityId();
      const d = { id: entityId, entityId, item: stack.name, count: entry.count, pos: { ...this.pos } };
      this.entities.push(d);
      this.excludedDropIds.add(entityId);
      entityIds.push(entityId);
      if (!firstDrop) firstDrop = d;
    }
    const entityId = entityIds[0];
    const drop = firstDrop;
    this.#commitSlots(next);
    for (const eid of entityIds) {
      const d = this.entities.find((e: any) => e.id === eid);
      if (d) this.emit('drop', { epoch: this.epoch, type: 'spawn', drop: d });
    }
    const shouldStepAway = (isAuto || stepAway === true) && toPlayer == null && Boolean(stepAwayPos) && selfClearingThrow !== true;
    const isSelfClearing = !shouldStepAway && toPlayer == null && resolvedSelfClearing && (stepAway === true || selfClearingThrow === true);
    if (shouldStepAway) {
      this.pos = { x: stepAwayPos.x, y: stepAwayPos.y, z: stepAwayPos.z };
    }
    return {
      status: 'ok',
      effects: FX.CONFIRMED,
      slot: resolvedSlot,
      ...(dropPlan.length > 1 && { slots: dropPlan.map((e) => e.slot) }),
      item: stack.name,
      count: resolvedCount,
      entityId,
      entityIds,
      drop,
      ...(shouldStepAway && { stepAwayPos, steppedAway: true }),
      ...(isSelfClearing && { selfClearingThrow: true, cleared: true }),
    };
  }

  window(args: Record<string, any> = {}, ctx: Record<string, any> = {}) {
    this.#guardInventory(ctx);
    if (args.action === 'craft') {
      const { item, count = 1, useTable = true } = args;
      const recipe = ctx.recipe ? [ctx.recipe.cost, ctx.recipe.yield, ctx.recipe.table] : Object.hasOwn(recipes, item) && recipes[item];
      if (!recipe) throw new ContractError(E.BAD_ARGUMENT, 'Unknown fixture recipe: ' + item);
      const [cost, yieldCount, table] = recipe;
      if (table && (!useTable || !this.findBlocks({ block: 'crafting_table', radius: 4, limit: 1 }).length)) {
        throw new ContractError(E.OUT_OF_REACH, 'Place a crafting table within reach.');
      }
      for (const [name, n] of Object.entries(cost as Record<string, number>)) {
        if (this.count(name) < n * count) {
          throw new ContractError(E.BAD_ARGUMENT, 'Missing recipe ingredient: ' + name, { hint: 'Gather ' + (n * count) + ' ' + name });
        }
      }
      const { slots } = this.slotSnapshot();
      const plan = simulateCraft(slots, { cost, item, count, yield: yieldCount, returns: ctx.recipe?.returns }, this.terrain().data);
      if (!plan.ok) {
        throw notSent(E.BAD_ARGUMENT, plan.reason === 'inventory_full' ? 'Inventory cannot hold craft results.' : 'Missing recipe ingredient.', plan.reason);
      }
      this.#commitSlots(plan.afterSlots);
      const res = { item, requested: count, crafted: yieldCount * count, partial: false, effects: FX.CONFIRMED };
      return { status: res.partial ? 'partial' : 'ok', action: 'craft', ...res };
    }

    const actualWindowId = this.slotLedger.current ? this.slotLedger.current.id : 0;
    if ((args.windowId != null && args.windowId !== actualWindowId) ||
        (args.generation != null && args.generation !== this.slotLedger.windowGeneration)) {
      return blocked('window_stale');
    }

    if (args.action === 'close') {
      const wasOpen = Boolean(this.slotLedger.current);
      if (wasOpen) {
        if (this.slotLedger.current.window) this.slotLedger.close(this.slotLedger.current.window);
        else {
          this.slotLedger.inventoryStateStale = true;
          this.slotLedger.closed = { ...this.slotLedger.current, generation: ++this.slotLedger.windowGeneration };
          this.slotLedger.current = null;
        }
      }
      this.cursor = null;
      return { status: 'ok', closed: wasOpen, alreadyClosed: !wasOpen, effects: FX.CONFIRMED };
    }

    const { slots: beforeSlots } = this.slotSnapshot();
    const totalSlots = beforeSlots.length;
    const data = this.terrain().data;
    const next = normalizeSlots(beforeSlots, data);

    if (args.action === 'click') {
      const slot = args.slot;
      if (!Number.isSafeInteger(slot) || slot < 0 || slot >= totalSlots) {
        throw notSent(E.BAD_ARGUMENT, `Window slot ${slot} out of bounds.`, 'bad_argument');
      }
      const button = args.button === 'right' ? 1 : 0;
      let slotItem = beforeSlots[slot] ? structuredClone(beforeSlots[slot]) : null;
      let cursor = this.cursor ? structuredClone(this.cursor) : null;
      if (!cursor && slotItem) {
        if (button === 0) {
          cursor = slotItem;
          slotItem = null;
        } else {
          const take = Math.ceil(slotItem.count / 2);
          cursor = { ...slotItem, count: take };
          slotItem = slotItem.count - take > 0 ? { ...slotItem, count: slotItem.count - take } : null;
        }
      } else if (cursor && !slotItem) {
        if (button === 0) {
          slotItem = cursor;
          cursor = null;
        } else {
          slotItem = { ...cursor, count: 1 };
          cursor = cursor.count - 1 > 0 ? { ...cursor, count: cursor.count - 1 } : null;
        }
      } else if (cursor && slotItem) {
        if (itemVariantKey(cursor) === itemVariantKey(slotItem)) {
          const maxStack = resolveMaxStackSize(slotItem, data);
          const room = Math.max(0, maxStack - slotItem.count);
          const put = button === 1 ? Math.min(1, room) : Math.min(cursor.count, room);
          if (put > 0) {
            slotItem = { ...slotItem, count: slotItem.count + put };
            cursor = cursor.count - put > 0 ? { ...cursor, count: cursor.count - put } : null;
          }
        } else {
          [slotItem, cursor] = [cursor, slotItem];
        }
      }
      this.#writeSlotInNorm(next, slot, slotItem);
      this.cursor = cursor;
      this.#commitSlots(next);
      const { slots: afterSlots } = this.slotSnapshot();
      return {
        status: 'ok',
        effects: FX.CONFIRMED,
        action: 'click',
        slot,
        changedSlots: diffSlotSnapshots(beforeSlots, afterSlots),
        cursor: this.cursor ? structuredClone(this.cursor) : null,
      };
    }

    if (args.action === 'quickMove') {
      const slot = args.slot;
      if (!Number.isSafeInteger(slot) || slot < 0 || slot >= totalSlots) {
        throw notSent(E.BAD_ARGUMENT, `Window slot ${slot} out of bounds.`, 'bad_argument');
      }
      const source = beforeSlots[slot] ? structuredClone(beforeSlots[slot]) : null;
      if (source) {
        const targets = [];
        if (slot >= 36 && slot <= STORAGE_SLOTS_END) {
          for (let i = STORAGE_SLOTS_START; i <= 35; i++) targets.push(i);
        } else if (slot >= STORAGE_SLOTS_START && slot <= 35) {
          for (let i = 36; i <= STORAGE_SLOTS_END; i++) targets.push(i);
        } else {
          for (let i = STORAGE_SLOTS_START; i <= STORAGE_SLOTS_END; i++) targets.push(i);
        }
        let remaining = source.count;
        const maxStack = resolveMaxStackSize(source, data);
        const srcKey = itemVariantKey(source);
        for (const t of targets) {
          if (remaining <= 0) break;
          const dest = next.storage.get(t);
          if (!dest || itemVariantKey(dest) !== srcKey || dest.count >= maxStack) continue;
          const add = Math.min(remaining, maxStack - dest.count);
          this.#writeSlotInNorm(next, t, { ...dest, count: dest.count + add });
          remaining -= add;
        }
        for (const t of targets) {
          if (remaining <= 0) break;
          if (next.storage.has(t)) continue;
          const add = Math.min(remaining, maxStack);
          this.#writeSlotInNorm(next, t, { ...source, count: add });
          remaining -= add;
        }
        this.#writeSlotInNorm(next, slot, remaining > 0 ? { ...source, count: remaining } : null);
        this.#commitSlots(next);
      }
      const { slots: afterSlots } = this.slotSnapshot();
      return {
        status: 'ok',
        effects: FX.CONFIRMED,
        action: 'quickMove',
        slot,
        changedSlots: diffSlotSnapshots(beforeSlots, afterSlots),
        cursor: this.cursor ? structuredClone(this.cursor) : null,
      };
    }

    if (args.action === 'move') {
      const { from, to } = args;
      if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from === to || from < 0 || to < 0 || from >= totalSlots || to >= totalSlots) {
        throw notSent(E.BAD_ARGUMENT, 'Window move requires distinct valid from and to slot indices.', 'bad_argument');
      }
      if (this.cursor != null) return blocked('cursor_unknown');
      const source = beforeSlots[from] ? structuredClone(beforeSlots[from]) : null;
      const target = beforeSlots[to] ? structuredClone(beforeSlots[to]) : null;
      if (!source) return blocked('missing_item');
      const moveCount = args.count ?? source.count;
      if (!Number.isSafeInteger(moveCount) || moveCount < 1 || moveCount > source.count) {
        throw notSent(E.BAD_ARGUMENT, `Invalid move count ${moveCount}.`, 'bad_argument');
      }
      const maxStack = resolveMaxStackSize(target ?? source, data);
      if ((target && (itemVariantKey(target) !== itemVariantKey(source) || target.count + moveCount > maxStack)) || moveCount > maxStack) {
        return blocked('target_slot_full');
      }
      this.#writeSlotInNorm(next, from, source.count - moveCount > 0 ? { ...source, count: source.count - moveCount } : null);
      this.#writeSlotInNorm(next, to, target ? { ...target, count: target.count + moveCount } : { ...source, count: moveCount });
      this.#commitSlots(next);
      const { slots: afterSlots } = this.slotSnapshot();
      return {
        status: 'ok',
        effects: FX.CONFIRMED,
        action: 'move',
        from,
        to,
        count: moveCount,
        changedSlots: diffSlotSnapshots(beforeSlots, afterSlots),
        cursor: null,
      };
    }

    throw notSent(E.BAD_ARGUMENT, 'Param "action" must be click, quickMove, move, craft, or close.', 'bad_argument');
  }

  async attackEntity(opts: Record<string, any> = {}, ctx: Record<string, any> = {}) {
    ctx.guard();
    const epoch = this.epoch, radius = opts.radius ?? 12, maxHits = opts.maxHits ?? 4, defs = this.terrain().data.entitiesByName;
    const mode = opts.mode ?? 'melee';
    if (opts.target === 'player') throw new ContractError(E.POLICY_DENIED, 'Players are never valid combat targets.');
    const targetId = opts.entityId ?? opts.targetId ?? ctx?.targetId;
    const match = this.entities.find(e => e.id === targetId);
    if (match) assertLegalCombatTarget(match);
    const hostile = (e: any) => isHostileEntity(e, defs);
    const target = this.nearbyEntities(radius)
      .filter(e => !isPlayerEntity(e) && !isNonCombatEntity(e) && e.isValid !== false)
      .find(e => (!opts.target || e.name === opts.target) && (targetId == null || e.id === targetId) && (opts.target || targetId != null || hostile(e)));
    const tracker = new CombatEvidenceTracker({ epoch, attackerEntityId: -1 });
    if (!target) {
      return {
        status: 'ok',
        target: opts.target ?? null,
        hits: 0,
        shotsFired: 0,
        confirmedHits: 0,
        killed: false,
        modeUsed: mode === 'ranged' ? 'ranged' : 'melee',
        weaponSwapped: false,
        combatWeaponSwaps: 0,
        effects: FX.CONFIRMED,
        reason: 'no_target',
      };
    }

    const rangedItem = this.#resolveRangedWeaponItem('main', this.heldItem === 'bow' || this.heldItem === 'crossbow' ? this.heldItem : null)
      ?? (this.heldItem === 'bow' || this.heldItem === 'crossbow' ? { name: this.heldItem } : null);
    const rangedWeaponName = (this.heldItem === 'bow' || this.heldItem === 'crossbow') ? this.heldItem : (rangedItem?.name ?? null);
    const hasRangedWeapon = Boolean(rangedWeaponName);
    const hasAmmo = hasRangedWeapon && Boolean(this.#findProjectileAmmo(rangedWeaponName, rangedItem));
    const dist = distance(target.pos, this.pos);
    const eyePos = { x: this.pos.x, y: this.pos.y + 1.62, z: this.pos.z };
    const hasLos = typeof this.clearRay === 'function'
      ? Boolean(this.clearRay(eyePos, offset(target.pos, 0, (target.height ?? 1.8) * 0.55, 0)))
      : true;
    const modeSel = selectCombatMode({
      mode,
      target,
      dist,
      hasLos,
      hasRangedWeapon,
      hasAmmo,
      targetUnreachable: false,
    });
    if (modeSel.mode === 'blocked') {
      return {
        status: 'blocked',
        reason: modeSel.reason,
        target: target.name,
        hits: 0,
        shotsFired: 0,
        confirmedHits: 0,
        killed: false,
        modeUsed: 'ranged',
        weaponSwapped: false,
        combatWeaponSwaps: 0,
        dispatch: 'notSent',
        effects: FX.CONFIRMED,
      };
    }

    let swings = 0;
    let shotsFired = 0;
    let weaponSwapped = false;
    let combatWeaponSwaps = 0;
    const priorHeld = this.heldItem;

    if (modeSel.mode === 'ranged') {
      if (rangedWeaponName && this.heldItem !== rangedWeaponName) {
        this.heldItem = rangedWeaponName;
        weaponSwapped = true;
        combatWeaponSwaps++;
      }
      for (let i = 0; i < maxHits && target.isValid !== false; i++) {
        ctx.guard();
        const shotRes = this.#fireProjectile({
          hand: 'main',
          weaponName: rangedWeaponName,
          weaponItem: rangedItem,
          aim: { entityId: target.id },
        });
        if (shotRes.status !== 'ok') {
          if (shotsFired === 0) {
            if (weaponSwapped) this.heldItem = priorHeld;
            return {
              ...shotRes,
              target: target.name,
              hits: 0,
              shotsFired: 0,
              confirmedHits: 0,
              killed: false,
              modeUsed: 'ranged',
              weaponSwapped,
              combatWeaponSwaps,
            };
          }
          break;
        }
        shotsFired++;
        tracker.recordAttempt({
          epoch, entityId: target.id, entityUuid: target.uuid ?? null, entity: target, weaponName: rangedWeaponName, kind: 'ranged',
        });
        tracker.onDamageEvent({
          epoch, targetId: target.id, targetUuid: target.uuid ?? null, causeId: -1, directId: -1, damageType: 'arrow',
        });
        swings++;
        if ((target.hitsToKill = (target.hitsToKill ?? 1) - 1) <= 0) {
          tracker.onEntityStatus({ epoch, entityId: target.id, entityUuid: target.uuid ?? null, status: 3 });
          target.isValid = false;
          break;
        }
      }
      if (weaponSwapped) this.heldItem = priorHeld;
    } else {
      for (let i = 0; i < maxHits && target.isValid !== false; i++) {
        ctx.guard();
        if (distance(target.pos, this.pos) > 3) {
          const nav = await this.navigate(Goals.entityBand(() => target.isValid !== false ? target : null, this.terrain(), { min: 0.5, max: 2.5, visible: true }), { mode: 'safe' }, ctx);
          if (!nav.reached) break;
        }
        assertLegalCombatTarget(target);
        this.lookAt(offset(target.pos, 0, (target.height ?? 1.8) * 0.65, 0), ctx);
        tracker.recordAttempt({
          epoch, entityId: target.id, entityUuid: target.uuid ?? null, entity: target, weaponName: this.heldItem,
        });
        tracker.onDamageEvent({ epoch, targetId: target.id, targetUuid: target.uuid ?? null, causeId: -1, directId: -1, damageType: 'player_attack' });
        swings++;
        if ((target.hitsToKill = (target.hitsToKill ?? 1) - 1) <= 0) {
          tracker.onEntityStatus({ epoch, entityId: target.id, entityUuid: target.uuid ?? null, status: 3 });
          target.isValid = false;
          break;
        }
      }
    }
    const summary = tracker.summary();
    return {
      status: swings > 0 && summary.confirmedHits === 0 ? 'unconfirmed' : 'ok',
      target: target.name,
      hits: swings,
      shotsFired,
      confirmedHits: summary.confirmedHits,
      killed: summary.killed,
      modeUsed: modeSel.mode,
      weaponSwapped,
      combatWeaponSwaps,
      effects: swings === 0 || summary.confirmedHits > 0 || summary.killed ? FX.CONFIRMED : FX.UNKNOWN,
    };
  }

  _allocEntityId() {
    const id = Math.max(this._nextEntityId ?? 1, ...this.entities.map(e => (Number.isInteger(e.id) ? e.id : 0) + 1));
    this._nextEntityId = id + 1;
    return id;
  }

  /**
   * Resolves expected item drop names for `blockName` from `blockLoot`, applying Silk Touch filtering from `toolItem`.
   */
  dropNames(blockName: any, toolItem: any = null) {
    const data = this.terrain().data;
    const loot = data?.blockLoot?.[blockName];
    if (!loot) return new Set([blockName]);
    const hasSilkTouch = Boolean(
      Array.isArray(toolItem?.enchants) && toolItem.enchants.some((e: any) => e.name === 'silk_touch')
    );
    return new Set(
      (loot.drops ?? [])
        .filter((d: any) => !(hasSilkTouch ? d.noSilkTouch : d.silkTouch))
        .map((d: any) => d.item)
        .filter(Boolean)
    );
  }

  async digAt({ x, y, z }: any, ctx: Record<string, any> = {}) {
    ctx.guard?.();
    const pos = { x, y, z };
    const block = this.blockAt(pos);
    const changed = (name: any) => !name ? 'unloaded' : ['air','cave_air','void_air'].includes(name) ? 'air' :
      ctx.expectedBlock && name !== ctx.expectedBlock ? 'block_changed' : null;
    const blockedTarget = (block: any,reason: any) => ({ status:'blocked',pos,block,dug:false,broken:false,obtained:0,
      effects:FX.CONFIRMED,dispatch:'notSent',reason });
    if (changed(block)) return blockedTarget(block,changed(block));
    if (['water', 'lava', 'bedrock'].includes(block)) {
      return { status: 'blocked', pos, block, dug: false, broken: false, obtained: 0, effects: FX.CONFIRMED, dispatch: 'notSent', reason: 'unbreakable' };
    }
    const data = this.terrain().data;
    const requireDrops = Boolean(ctx?.requireDrops);
    const resolveDig = (targetName: any) => {
      const def = data?.blocksByName?.[targetName];
      const harvestTools = def?.harvestTools;
      const { slots } = this.slotSnapshot();
      const candidateItems = [];
      for (let slot = STORAGE_SLOTS_START; slot <= OFFHAND_SLOT; slot++) {
        const item = slots[slot];
        if (!item || item.count <= 0) continue;
        const itemId = item.type ?? data?.itemsByName?.[item.name]?.id ?? null;
        candidateItems.push({ ...item, slot, itemId });
      }
      const heldTool = this.heldItem
        ? (candidateItems.find(i => i.slot >= 36 && i.slot <= 44 && i.name === this.heldItem) ??
           candidateItems.find(i => i.name === this.heldItem) ??
           null)
        : null;
      const canHarvest = (toolItem: any) => {
        if (!harvestTools) return true;
        return toolItem?.itemId != null && Boolean(harvestTools[toolItem.itemId]);
      };
      const eligibleItems = candidateItems.filter(toolItem =>
        canHarvest(toolItem) && (!requireDrops || this.dropNames(targetName, toolItem).size > 0)
      );
      const bareHandEligible = canHarvest(null) && (!requireDrops || this.dropNames(targetName, null).size > 0);
      if (!eligibleItems.length && !bareHandEligible) {
        return { hasHarvestTool: false, toolItem: null, drops: new Set() };
      }
      const eligibleHeld = heldTool && eligibleItems.includes(heldTool) ? heldTool : null;
      let selectedTool = null;
      if (eligibleItems.length > 0) {
        const choice = chooseMiningTool({
          block: {
            name: targetName,
            hardness: def?.hardness ?? 1,
            harvestTools,
            digTime: (type: any) => (type === null ? Infinity : undefined),
          },
          items: eligibleItems,
          held: eligibleHeld,
          requireHarvestTool: !bareHandEligible,
          harvestTools,
        });
        selectedTool = (choice as any).item ?? null;
      }
      return {
        hasHarvestTool: true,
        toolItem: selectedTool,
        drops: this.dropNames(targetName, selectedTool),
      };
    };
    let targetBlock = block;
    let digPlan = resolveDig(targetBlock);
    if (requireDrops && (!digPlan.hasHarvestTool || digPlan.drops.size === 0)) {
      return { status: 'blocked', pos, block: targetBlock, dug: false, broken: false, obtained: 0, effects: FX.CONFIRMED, dispatch: 'notSent', reason: 'needs_tool' };
    }
    const collect = ctx?.collect ?? false;
    const autoApproach = ctx?.autoApproach ?? true;
    const inReach = () => Boolean(new WorldGeometry(this.terrain()).ready('dig', this.workPose(), pos));
    if (!inReach()) {
      if (ctx?.direct || !autoApproach) {
        return { status: 'blocked', pos, block: targetBlock, dug: false, broken: false, obtained: 0, effects: FX.CONFIRMED, dispatch: 'notSent', reason: 'out_of_reach' };
      }
      const goal = Goals.reachFace([pos], 'dig', this.terrain(), { accept: (_p: any,b: any) => !changed(b.name) });
      const nav = await this.navigate(goal, { mode:'safe',maxBreak:0,maxPlace:0,allowOpenDoors:false }, ctx);
      ctx.guard?.();
      const liveBlock = this.blockAt(pos);
      if (changed(liveBlock)) return blockedTarget(liveBlock,changed(liveBlock));
      if (!nav.reached || !inReach()) {
        return { status: 'blocked', pos, block: liveBlock, dug: false, broken: false, obtained: 0, effects: FX.CONFIRMED, dispatch: 'notSent', reason: 'out_of_reach' };
      }
      if (liveBlock !== targetBlock) {
        targetBlock = liveBlock;
        digPlan = resolveDig(targetBlock);
        if (requireDrops && (!digPlan.hasHarvestTool || digPlan.drops.size === 0)) {
          return { status: 'blocked', pos, block: targetBlock, dug: false, broken: false, obtained: 0, effects: FX.CONFIRMED, dispatch: 'notSent', reason: 'needs_tool' };
        }
      }
    }
    this.authorize('dig', pos);
    this.setBlock(pos, 'air');
    this.emit('serverBlock', { epoch: this.epoch, pos, state: 'air' });
    const [dropName] = digPlan.drops;
    let obtained = 0;
    if (digPlan.hasHarvestTool && dropName) {
      if (collect) {
        obtained = 1;
        this.inventory[dropName] = this.count(dropName) + obtained;
        this.emit('serverInventory', { epoch: this.epoch, seq: ++this.invSeq });
      } else {
        const entityId = this._allocEntityId();
        const drop = {
          id: entityId,
          entityId,
          type: 'item',
          name: 'item',
          item: dropName,
          count: 1,
          pos: { x: pos.x + 0.5, y: pos.y + 0.2, z: pos.z + 0.5 },
        };
        this.entities.push(drop);
        this.emit('drop', { epoch: this.epoch, type: 'spawn', entityId, item: dropName, count: 1, drop });
      }
    }
    return { status: 'ok', pos, block: targetBlock, dug: true, broken: true, obtained, effects: FX.CONFIRMED };
  }
}
