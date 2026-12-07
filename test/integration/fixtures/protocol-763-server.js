import { AsyncLocalStorage, createHook } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import protocol from 'minecraft-protocol';
import chunkFactory from 'prismarine-chunk';
import minecraftData from 'minecraft-data';
import vec3 from 'vec3';
import { MineflayerAdapter, createMineflayerDriver } from '../../../dist/body/index.js';
import { AUTONOMY_TIERS as T } from '../../../dist/body/autonomy-stack.js';
import { DaemonCore, PrivateHttpServer } from '../../../dist/daemon/index.js';
import { DaemonClient, StdioMcpBridge, lineTransport } from '../../../dist/bridge/index.js';
import { OwnerRegistry } from '../../../dist/policy/index.js';
import { ScriptRunner } from '../../../dist/runner/index.js';
import { formatTraceLine } from '../../../scripts/logs-inspect.mjs';

export const VERSION = '1.20.1';
export const OWNER = 'ZSHqwert';
export const data = minecraftData(VERSION);
const Chunk = chunkFactory(VERSION);
const { Vec3 } = vec3;
const faces = [[0,-1,0],[0,1,0],[0,0,-1],[0,0,1],[-1,0,0],[1,0,0]];
const zeroVelocity = { x: 0, y: 0, z: 0 };
const eyeHeight = 1.62;
const p = (x, y, z) => ({ x, y, z });
const cellKey = ({ x, y, z }) => `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
const pos = ({ x, y, z }) => ({ x, y, z });
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
export function clampToBlockAABB(eye, at) {
  const bx = Math.floor(at.x), by = Math.floor(at.y), bz = Math.floor(at.z);
  return p(clamp(eye.x, bx, bx + 1), clamp(eye.y, by, by + 1), clamp(eye.z, bz, bz + 1));
}
const blockReachDistance = (eye, at) => distance(eye, clampToBlockAABB(eye, at));
const entityReachDistance = (eye, target) => {
  const def = data.entitiesByName[target.kind];
  const halfW = (def?.width ?? 0.6) / 2;
  const h = def?.height ?? 1.8;
  return distance(eye, p(
    clamp(eye.x, target.at.x - halfW, target.at.x + halfW),
    clamp(eye.y, target.at.y, target.at.y + h),
    clamp(eye.z, target.at.z - halfW, target.at.z + halfW),
  ));
};
const uuid = (id) => `10000000-0000-4000-8000-${id.toString(16).padStart(12, '0')}`;
const item = (name, count = 1, damage = null) => ({ name, count, ...(damage != null ? { damage } : {}) });
const sameItem = (a, b) => a?.name === b?.name && a?.count === b?.count && (a?.damage ?? null) === (b?.damage ?? null);
const stackLimit = (i) => data.itemsByName[i.name].stackSize;
const SMELT_RECIPES = { raw_iron: 'iron_ingot', raw_gold: 'gold_ingot', cobblestone: 'stone', raw_copper: 'copper_ingot' };
const FUEL_TICKS = { coal: 8, charcoal: 8, oak_planks: 2, oak_log: 2 };
const TRANSPARENT_BLOCKS = new Set([
  'air', 'cave_air', 'void_air', 'water', 'flowing_water', 'lava', 'flowing_lava',
  'grass', 'short_grass', 'tall_grass', 'fern', 'large_fern', 'wheat', 'carrots', 'potatoes', 'beetroots', 'sugar_cane', 'torch',
]);
const DELAYABLE_PACKETS = new Set(['block_change', 'set_slot', 'window_items', 'entity_metadata', 'collect', 'acknowledge_player_digging']);

const recipes = [
  ['oak_planks', 4, [['oak_log']]],
  ['stick', 4, [['oak_planks'], ['oak_planks']]],
  ['crafting_table', 1, [['oak_planks','oak_planks'], ['oak_planks','oak_planks']]],
  ['stone_hoe', 1, [['cobblestone','cobblestone'], [null,'stick'], [null,'stick']]],
  ['stone_hoe', 1, [['cobblestone','cobblestone'], ['stick',null], ['stick',null]]],
];

function yawToCardinal(yaw) {
  const dirs = ['south', 'west', 'north', 'east'];
  const idx = Math.floor((((Number(yaw) || 0) * 4) / 360) + 0.5) & 3;
  return dirs[idx];
}

function stateIdWithProps(name, props = {}) {
  const def = data.blocksByName[name];
  if (!def) return null;
  if (!props || Object.keys(props).length === 0 || !Array.isArray(def.states) || def.states.length === 0) {
    return def.defaultState;
  }
  let offset = 0;
  let stride = 1;
  for (let i = def.states.length - 1; i >= 0; i--) {
    const st = def.states[i];
    const vals = st.type === 'bool' ? ['true', 'false'] : (st.values ?? []);
    const num = st.num_values || vals.length || 1;
    let idx = 0;
    if (Object.hasOwn(props, st.name)) {
      const wantStr = String(props[st.name]);
      const found = vals.findIndex((v) => String(v) === wantStr);
      if (found >= 0) idx = found;
    } else {
      const defOffset = def.defaultState - def.minStateId;
      idx = Math.floor(defOffset / stride) % num;
    }
    offset += idx * stride;
    stride *= num;
  }
  return def.minStateId + offset;
}

const BUILD_PLACEABLE_RE = /^(?:crafting_table|furnace|dirt|cobblestone|stone_bricks|bricks|deepslate_bricks|glass_pane|torch|chest|.+_(?:planks|log|stairs|slab|door|fence|pane))$/;

function wireItem(i) {
  if (!i) return { present: false };
  const base = { present: true, itemId: data.itemsByName[i.name].id, itemCount: i.count };
  if (Number.isInteger(i.damage) && i.damage > 0) {
    base.nbtData = { type: 'compound', name: '', value: { Damage: { type: 'int', value: i.damage } } };
  }
  return base;
}

export function ciScale(ms) {
  return process.env.CI === 'true' ? Math.round(ms * 1.5) : ms;
}

export async function until(check, label, ms = 4000) {
  const end = performance.now() + ciScale(ms);
  do {
    const value = check();
    if (value) return value;
    await sleep(5);
  } while (performance.now() < end);
  assert.fail(`Timed out: ${label}`);
}

export function formatPacketSummary(pkt) {
  const dir = pkt.dir === 'out' ? 'C->S' : 'S->C';
  const extras = [];
  if (pkt.location) extras.push(`loc=(${pkt.location.x},${pkt.location.y},${pkt.location.z})`);
  if (pkt.status !== undefined) extras.push(`status=${pkt.status}`);
  if (pkt.slot !== undefined) extras.push(`slot=${pkt.slot}`);
  if (pkt.windowId !== undefined) extras.push(`win=${pkt.windowId}`);
  if (pkt.health !== undefined) extras.push(`hp=${pkt.health}`);
  if (pkt.type !== undefined && pkt.name === 'block_change') extras.push(`block=${data.blocksByStateId[pkt.type]?.name ?? pkt.type}`);
  if (pkt.collectedEntityId !== undefined) extras.push(`collect=${pkt.collectedEntityId}->${pkt.collectorEntityId}`);
  return `t=${pkt.tick ?? 0} [L${pkt.life ?? 0}] ${dir} ${pkt.name}${extras.length ? ` ${extras.join(' ')}` : ''}`;
}

export function formatFailureDiagnostics(stack, limit = 15) {
  const lines = ['=== Integration Failure Timeline ==='];
  const traceEvents = stack?.core?.trace?.recent?.(limit) ?? [];
  lines.push(`--- Last ${traceEvents.length} flight-recorder events ---`);
  if (traceEvents.length === 0) lines.push('  (no flight-recorder events)');
  else for (const ev of traceEvents) lines.push(`  ${formatTraceLine(ev)}`);

  const packets = stack?.world?.trace?.slice(-limit) ?? [];
  lines.push(`--- Last ${packets.length} 763 protocol packets ---`);
  if (packets.length === 0) lines.push('  (no 763 packets)');
  else for (const pkt of packets) lines.push(`  ${formatPacketSummary(pkt)}`);
  lines.push('====================================');
  return lines.join('\n');
}

export async function withFailureTimeline(t, stack, fn, limit = 15) {
  try {
    return await fn();
  } catch (err) {
    const diag = formatFailureDiagnostics(stack, limit);
    t?.diagnostic?.(diag);
    console.error(diag);
    throw err;
  }
}

// Independent 763 wire fixture oracle with promoted furnace/bucket capabilities
// and opt-in 12670 real-server fault simulations (3D LOS occlusion, tool durability,
// full-inventory drop/re-pickup collision, and packet delay/reordering jitter).
export class ProtocolWorld {
  constructor({
    spawn = p(0.5, 64, 0.5),
    floor = 63,
    columns = [-1, 1, -1, 1],
    inventory = {},
    ticking = true,
    buckets = false,
    enforceLineOfSight = false,
    simulateDurability = false,
    packetDelayMs = 0,
    packetJitterMs = 0,
    reorderPackets = false,
  } = {}) {
    assert.equal(data.version.version, 763);
    this.spawn = spawn;
    this.pose = pos(spawn);
    this.look = { yaw: -90, pitch: 0 };
    this.floor = floor;
    this.columns = new Map();
    this.bounds = columns;
    this.slots = Array(46).fill(null);
    this.grid = Array(5).fill(null);
    this.containers = new Map();
    this.furnaces = new Map();
    this.window = null;
    this.cursor = null;
    this.hotbar = 0;
    this.windowId = 0;
    this.windowRevision = 0;
    this.air = 300;
    this.health = 20;
    this.life = 0;
    this.clockTicks = 0;
    this.nextEntity = 100;
    this.teleportId = 0;
    this.entities = new Map();
    this.loot = new Map();
    this.pickupFaults = new Map();
    this.omitBreakReceipt = new Set();
    this.trace = [];
    this.path = [];
    this.errors = [];
    this.ticking = ticking;
    this.buckets = buckets;
    this.enforceLineOfSight = enforceLineOfSight;
    this.simulateDurability = simulateDurability;
    this.packetDelayMs = packetDelayMs;
    this.packetJitterMs = packetJitterMs;
    this.reorderPackets = reorderPackets;
    this.smelted = 0;
    this.toolsBroken = 0;
    this.rejectedOccluded = 0;
    this.pickupBlockedFull = 0;
    this._delayTimers = new Set();
    this._heldPacket = null;
    Object.entries(inventory).forEach(([name, spec], index) => {
      this.slots[9 + index] = typeof spec === 'object' && spec !== null
        ? item(spec.name ?? name, spec.count ?? 1, spec.damage ?? null)
        : item(name, spec);
    });
    const [x0, x1, z0, z1] = this.bounds;
    for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) this.column(x, z);
  }

  column(x, z) {
    const key = `${x},${z}`;
    if (!this.columns.has(key)) {
      const chunk = new Chunk();
      for (let dx = 0; dx < 16; dx++) for (let dz = 0; dz < 16; dz++) {
        chunk.setBlockStateId(new Vec3(dx, this.floor, dz), data.blocksByName.grass_block.defaultState);
      }
      this.columns.set(key, { x, z, chunk });
    }
    return this.columns.get(key).chunk;
  }

  stateAt(at) {
    const chunk = this.columns.get(`${Math.floor(at.x / 16)},${Math.floor(at.z / 16)}`)?.chunk;
    return chunk?.getBlockStateId(new Vec3(Math.floor(at.x) & 15, Math.floor(at.y), Math.floor(at.z) & 15));
  }

  block(at) { return data.blocksByStateId[this.stateAt(at)]?.name; }

  setBlock(at, name, state = data.blocksByName[name]?.defaultState, broadcast = true) {
    assert.equal(data.blocksByStateId[state]?.name, name, `Invalid block state for ${name}`);
    this.column(Math.floor(at.x / 16), Math.floor(at.z / 16))
      .setBlockStateId(new Vec3(Math.floor(at.x) & 15, Math.floor(at.y), Math.floor(at.z) & 15), state);
    if (broadcast) this.send('block_change', { location: pos(at), type: state });
  }

  setWheat(at, age) { this.setBlock(at, 'wheat', data.blocksByName.wheat.minStateId + age); }
  count(name) { return this.slots.slice(9, 46).reduce((n, s) => n + (s?.name === name ? s.count : 0), 0); }
  counts() { return Object.fromEntries([...new Set(this.slots.slice(9).flatMap((s) => (s ? [s.name] : [])))].map((n) => [n, this.count(n)])); }
  eye(at = this.pose) { return p(at.x, at.y + eyeHeight, at.z); }

  submerged(at = this.pose) {
    const eye = this.eye(at);
    if (this.block(eye) !== 'water') return false;
    return this.block(p(eye.x, Math.floor(eye.y) + 1, eye.z)) === 'water' || eye.y % 1 < 8 / 9;
  }

  _rayBlocked(from, goal, targetCell) {
    const dx = goal.x - from.x, dy = goal.y - from.y, dz = goal.z - from.z;
    const len = Math.hypot(dx, dy, dz);
    if (len < 0.05) return false;
    const steps = Math.max(8, Math.ceil(len / 0.08));
    for (let i = 1; i < steps; i++) {
      const t = i / steps;
      const cx = Math.floor(from.x + dx * t);
      const cy = Math.floor(from.y + dy * t);
      const cz = Math.floor(from.z + dz * t);
      if (cx === targetCell.x && cy === targetCell.y && cz === targetCell.z) return false;
      const b = this.block(p(cx, cy, cz));
      if (b && !TRANSPARENT_BLOCKS.has(b)) return true;
    }
    return false;
  }

  isOccluded3D(targetAt, faceIndex = null, from = this.eye()) {
    const targetCell = p(Math.floor(targetAt.x), Math.floor(targetAt.y), Math.floor(targetAt.z));
    if (Number.isInteger(faceIndex) && faces[faceIndex]) {
      const f = faces[faceIndex];
      const aim = p(targetCell.x + 0.5 + f[0] * 0.49, targetCell.y + 0.5 + f[1] * 0.49, targetCell.z + 0.5 + f[2] * 0.49);
      return this._rayBlocked(from, aim, targetCell);
    }
    const center = p(targetCell.x + 0.5, targetCell.y + 0.5, targetCell.z + 0.5);
    if (!this._rayBlocked(from, center, targetCell)) return false;
    return faces.every((f) => this._rayBlocked(from, p(targetCell.x + 0.5 + f[0] * 0.49, targetCell.y + 0.5 + f[1] * 0.49, targetCell.z + 0.5 + f[2] * 0.49), targetCell));
  }

  _writeNow(name, packet) {
    if (!this.client) return;
    if (['position','respawn','update_health','block_change','entity_metadata','collect','set_slot','window_items'].includes(name)) {
      this.trace.push({ dir: 'in', name, tick: this.clockTicks, life: this.life, ...packet });
    }
    this.client.write(name, packet);
  }

  send(name, packet) {
    if (!this.client) return;
    const delayBase = this.packetDelayMs > 0 || this.packetJitterMs > 0 ? this.packetDelayMs : 0;
    if (DELAYABLE_PACKETS.has(name) && (delayBase > 0 || this.packetJitterMs > 0 || this.reorderPackets)) {
      if (this.reorderPackets && !this._heldPacket) {
        this._heldPacket = { name, packet };
        const t = setTimeout(() => {
          this._delayTimers.delete(t);
          if (this._heldPacket) {
            const held = this._heldPacket;
            this._heldPacket = null;
            this._writeNow(held.name, held.packet);
          }
        }, Math.max(15, delayBase + this.packetJitterMs));
        this._delayTimers.add(t);
        return;
      }
      const jitter = this.packetJitterMs > 0 ? ((this.trace.length * 17) % (this.packetJitterMs + 1)) : 0;
      const waitMs = delayBase + jitter;
      const sendAndFlushHeld = () => {
        this._writeNow(name, packet);
        if (this.reorderPackets && this._heldPacket) {
          const held = this._heldPacket;
          this._heldPacket = null;
          this._writeNow(held.name, held.packet);
        }
      };
      if (waitMs <= 0) {
        sendAndFlushHeld();
      } else {
        const t = setTimeout(() => {
          this._delayTimers.delete(t);
          sendAndFlushHeld();
        }, waitMs);
        this._delayTimers.add(t);
      }
      return;
    }
    this._writeNow(name, packet);
  }

  async listen() {
    this.server = protocol.createServer({ version: VERSION, 'online-mode': false, encryption: false, host: '127.0.0.1', port: 0 });
    await once(this.server, 'listening');
    this.endpoint = { host: '127.0.0.1', port: this.server.socketServer.address().port };
    this.server.on('error', (err) => this.errors.push(err));
    this.server.on('playerJoin', (client) => this.join(client));
    if (this.ticking) this.startTicks();
    return this;
  }

  join(client) {
    this.client = client;
    this.selfId = client.id;
    client.socket.setNoDelay(true);
    client.on('error', (err) => this.errors.push(err));
    client.on('packet', (packet, { name }) => {
      if (['block_dig','block_place','use_item','use_entity','window_click','held_item_slot','close_window','chat_message','client_command'].includes(name)) {
        this.trace.push({ dir: 'out', name, tick: this.clockTicks, life: this.life, at: performance.now(), ...packet });
      }
      try { this.onPacket(name, packet); }
      catch (err) { this.errors.push(err); client.end(`fixture packet: ${name}: ${err.message}`); }
    });
    const login = data.loginPacket;
    client.write('login', { ...login, entityId: this.selfId, hashedSeed: 0n, isFlat: true, viewDistance: 8, simulationDistance: 8 });
    this.teleport(this.spawn);
    this.sendColumns();
    client.write('held_item_slot', { slot: this.hotbar });
    this.sendWindow(0);
    this.setHealth(20);
    for (const entity of this.entities.values()) this.sendSpawn(entity);
  }

  sendColumns() {
    for (const { x, z, chunk } of this.columns.values()) {
      this._writeNow('map_chunk', {
        x, z, heightmaps: { type: 'compound', name: '', value: {} }, chunkData: chunk.dump(), blockEntities: [], ...chunk.dumpLight(),
      });
    }
  }

  async close() {
    this.stopTicks();
    for (const t of this._delayTimers) clearTimeout(t);
    this._delayTimers.clear();
    this._heldPacket = null;
    if (!this.server) return;
    const closed = once(this.server, 'close');
    this.server.close();
    await closed;
    assert.deepEqual(this.errors, [], 'protocol fixture errors');
  }

  startTicks() { this.timer ??= setInterval(() => this.advance(), 50); }
  stopTicks() { clearInterval(this.timer); this.timer = null; }

  teleport(at) {
    this.pose = pos(at);
    this.send('position', { ...this.pose, yaw: -90, pitch: 0, flags: 0, teleportId: ++this.teleportId });
    return this.teleportId;
  }

  setAir(value, entity = this.selfId) {
    if (entity === this.selfId) this.air = value;
    this.send('entity_metadata', { entityId: entity, metadata: [{ key: 1, type: 'int', value }] });
  }

  setHealth(health) {
    this.health = health;
    this.send('update_health', { health, food: 20, foodSaturation: 5 });
  }

  respawn(at) {
    this.life++;
    this.air = 300;
    this.window = null;
    this.cursor = null;
    this.grid.fill(null);
    this.slots.fill(null);
    this.dig = null;
    this.send('respawn', {
      dimension: 'minecraft:overworld', worldName: 'minecraft:overworld', hashedSeed: 0n, gamemode: 0,
      previousGamemode: 0, isDebug: false, isFlat: true, copyMetadata: false, portalCooldown: 0,
    });
    this.teleport(at);
    this.sendColumns();
    this.sendWindow(0);
    this.setHealth(20);
    for (const entity of this.entities.values()) this.sendSpawn(entity);
  }

  _tickFurnaces() {
    if (this.clockTicks % 4 !== 0) return;
    for (const [, f] of this.furnaces) {
      const [input, fuel, output] = f.items;
      const outName = input ? SMELT_RECIPES[input.name] : null;
      if (!outName) continue;
      if (!f.fuel && fuel && FUEL_TICKS[fuel.name]) {
        f.fuel = FUEL_TICKS[fuel.name];
        f.items[1] = fuel.count > 1 ? { ...fuel, count: fuel.count - 1 } : null;
      }
      if (!f.fuel) continue;
      if (output && (output.name !== outName || output.count >= stackLimit(output))) continue;
      f.fuel--;
      f.smelted++;
      this.smelted++;
      f.items[0] = input.count > 1 ? { ...input, count: input.count - 1 } : null;
      f.items[2] = item(outName, (output?.count ?? 0) + 1);
      if (this.window?.kind === 'furnace' && this.window.items === f.items) {
        this.sendWindow(this.window.id);
      }
    }
  }

  advance(ticks = 1) {
    for (let n = 0; n < ticks; n++) {
      this.clockTicks++;
      if (this.health <= 0) continue;
      if (this.submerged()) {
        if (this.air > 0) this.setAir(this.air - 1);
        else if (this.clockTicks % 20 === 0) this.setHealth(Math.max(0, this.health - 2));
      } else if (this.air < 300) this.setAir(Math.min(300, this.air + 4));
      for (const e of this.entities.values()) {
        if (e.kind === 'item' && this.clockTicks >= e.pickupTick && this.inPickupRange(e.at)) this.collect(e);
      }
      this._tickFurnaces();
    }
  }

  inPickupRange(at) {
    const dy = at.y - this.pose.y;
    return Math.abs(this.pose.x - at.x) < 1.425 && Math.abs(this.pose.z - at.z) < 1.425 && dy > -0.75 && dy < 2.3;
  }

  player(name, at) { return this.spawnEntity('player', at, { name }); }
  mob(kind, at, extra) { return this.spawnEntity(kind, at, extra); }

  moveEntity(entity, at) {
    entity.at = pos(at);
    this.send('entity_teleport', { entityId: entity.id, ...entity.at, yaw: 0, pitch: 0, onGround: true });
  }

  spawnEntity(kind, at, extra = {}) {
    const id = this.nextEntity++;
    const entity = { id, uuid: uuid(id), kind, at: pos(at), ...extra };
    this.entities.set(id, entity);
    this.sendSpawn(entity);
    return entity;
  }

  sendSpawn(e) {
    if (e.kind === 'player') {
      this.send('player_info', { action: { add_player: true, update_listed: true, update_game_mode: true }, data: [{
        uuid: e.uuid, player: { name: e.name, properties: [] }, listed: true, gamemode: 0,
      }] });
      this.send('named_entity_spawn', { entityId: e.id, playerUUID: e.uuid, ...e.at, yaw: 0, pitch: 0 });
    } else {
      this.send('spawn_entity', {
        entityId: e.id, objectUUID: e.uuid, type: data.entitiesByName[e.kind].id, ...e.at,
        yaw: 0, pitch: 0, headPitch: 0, objectData: e.objectData ?? 0, velocity: e.velocity ?? zeroVelocity,
      });
      if (e.held) this.send('entity_equipment', { entityId: e.id, equipments: [{ slot: 0, item: wireItem(item(e.held)) }] });
      if (e.kind === 'item') this.send('entity_metadata', { entityId: e.id, metadata: [{
        key: data.entitiesByName.item.metadataKeys.indexOf('item'), type: 'item_stack', value: wireItem(e.stack),
      }] });
    }
  }

  drop(at, name, count = 1, pickupDelayTicks = 2) {
    return this.spawnEntity('item', at, { stack: item(name, count), pickupTick: this.clockTicks + pickupDelayTicks });
  }

  removeEntity(e) {
    this.entities.delete(e.id);
    this.send('entity_destroy', { entityIds: [e.id] });
  }

  collect(e) {
    if (this.pickupFaults.has(e.id)) {
      const collector = this.pickupFaults.get(e.id);
      if (collector) this.send('collect', { collectedEntityId: e.id, collectorEntityId: collector.id, pickupItemCount: e.stack.count });
      this.removeEntity(e);
      return;
    }
    let slot = this.slots.findIndex((s, i) => i >= 9 && i <= 44 && s?.name === e.stack.name && s.count + e.stack.count <= stackLimit(s));
    if (slot < 0) slot = this.slots.findIndex((s, i) => i >= 9 && i <= 44 && !s);
    if (slot < 0) {
      this.pickupBlockedFull++;
      return;
    }
    this.send('collect', { collectedEntityId: e.id, collectorEntityId: this.selfId, pickupItemCount: e.stack.count });
    this.setSlot(slot, e.stack.name, (this.slots[slot]?.count ?? 0) + e.stack.count, this.slots[slot]?.damage ?? null);
    this.removeEntity(e);
  }

  chat(from, text) {
    this.send('player_chat', {
      senderUuid: from.uuid, index: this.chatIndex = (this.chatIndex ?? -1) + 1, plainMessage: text,
      timestamp: BigInt(Date.now()), salt: 0n, previousMessages: [], filterType: 0, type: 0,
      networkName: JSON.stringify({ text: from.name }),
    });
  }

  setSlot(slot, name, count, damage = null) {
    this.slots[slot] = count > 0 ? item(name, count, damage) : null;
    this.send('set_slot', { windowId: 0, stateId: ++this.windowRevision, slot, item: wireItem(this.slots[slot]) });
  }

  windowSlots(id) {
    if (id === 0) {
      const slots = this.slots.slice();
      slots.splice(0, 5, ...this.grid);
      return slots;
    }
    return [...this.window.items, ...this.slots.slice(9, 45)];
  }

  sendWindow(id) {
    this.send('window_items', {
      windowId: id, stateId: ++this.windowRevision, items: this.windowSlots(id).map(wireItem), carriedItem: wireItem(this.cursor),
    });
  }

  open(kind, at) {
    const key = cellKey(at);
    if (kind === 'chest') {
      if (!this.containers.has(key)) this.containers.set(key, Array(27).fill(null));
      this.window = { id: ++this.windowId, kind, items: this.containers.get(key) };
      this.send('open_window', { windowId: this.window.id, inventoryType: 2, windowTitle: JSON.stringify({ text: kind }) });
    } else if (kind === 'furnace') {
      if (!this.furnaces.has(key)) this.furnaces.set(key, { items: Array(3).fill(null), fuel: 0, smelted: 0 });
      this.window = { id: ++this.windowId, kind, items: this.furnaces.get(key).items };
      this.send('open_window', { windowId: this.window.id, inventoryType: 13, windowTitle: JSON.stringify({ text: 'Furnace' }) });
    } else if (kind === 'smithing_table') {
      this.window = { id: ++this.windowId, kind, items: Array(4).fill(null) };
      this.send('open_window', { windowId: this.window.id, inventoryType: 20, windowTitle: JSON.stringify({ text: 'Upgrade Gear' }) });
    } else {
      this.window = { id: ++this.windowId, kind, items: Array(10).fill(null) };
      this.send('open_window', { windowId: this.window.id, inventoryType: 11, windowTitle: JSON.stringify({ text: kind }) });
    }
    this.sendWindow(this.window.id);
  }

  resultFor(grid, size) {
    for (const [name, count, shape] of recipes) for (let y = 0; y <= size - shape.length; y++) for (let x = 0; x <= size - shape[0].length; x++) {
      if (grid.slice(1).every((s, i) => (s?.name ?? null) === (shape[Math.floor(i / size) - y]?.[(i % size) - x] ?? null))) return item(name, count);
    }
    return null;
  }

  _spawnDroppedFromPlayer(stack) {
    const a = (this.look.yaw ?? -90) * Math.PI / 180;
    const b = (this.look.pitch ?? 0) * Math.PI / 180;
    const dir = p(-Math.sin(a) * Math.cos(b), -Math.sin(b), Math.cos(a) * Math.cos(b));
    const dropAt = p(this.pose.x + dir.x * 1.8, this.pose.y + 0.3, this.pose.z + dir.z * 1.8);
    return this.drop(dropAt, stack.name, stack.count, 40);
  }

  click({ windowId, slot, mode, mouseButton }) {
    if (windowId !== 0 && this.window?.id !== windowId) return;
    if (mode === 5 && slot === -999) { this.sendWindow(windowId); return; }
    if (mode === 0 && slot === -999 && this.cursor) {
      const thrown = mouseButton === 1 ? item(this.cursor.name, 1) : this.cursor;
      this._spawnDroppedFromPlayer(thrown);
      this.cursor = mouseButton === 1 && this.cursor.count > 1 ? item(this.cursor.name, this.cursor.count - 1) : null;
      this.send('set_slot', { windowId: -1, stateId: ++this.windowRevision, slot: -1, item: wireItem(this.cursor) });
      return;
    }
    const before = this.windowSlots(windowId);
    if (slot < 0 || slot >= before.length) return;
    const local = windowId === 0 ? this.grid : this.window.items;
    const prefix = local.length;
    const craft = windowId === 0 || this.window.kind === 'crafting_table';
    const size = windowId === 0 ? 2 : 3;
    const inv = (i) => (windowId === 0 ? i : i - prefix + 9);
    const get = (i) => (i < prefix ? local[i] : this.slots[inv(i)]);
    const put = (i, j) => { if (i < prefix) local[i] = j; else this.slots[inv(i)] = j; };
    const add = (i, stack) => {
      const previous = get(i);
      if (previous && previous.name !== stack.name) return stack;
      const take = Math.min(stack.count, stackLimit(stack) - (previous?.count ?? 0));
      if (take > 0) put(i, item(stack.name, (previous?.count ?? 0) + take));
      return stack.count === take ? null : item(stack.name, stack.count - take);
    };
    const consumeRecipe = () => {
      for (let i = 1; i < prefix; i++) if (local[i]) local[i] = local[i].count === 1 ? null : item(local[i].name, local[i].count - 1);
    };
    const there = get(slot);
    if (mode === 4 && there) {
      const count = mouseButton === 1 ? there.count : 1;
      this._spawnDroppedFromPlayer(item(there.name, count));
      put(slot, there.count > count ? item(there.name, there.count - count, there.damage ?? null) : null);
    } else if (mode === 0 && craft && slot === 0) {
      if (there && !this.cursor) { this.cursor = there; consumeRecipe(); }
    } else if (mode === 0 && mouseButton === 0) {
      if (this.cursor && there?.name === this.cursor.name) this.cursor = add(slot, this.cursor);
      else { put(slot, this.cursor); this.cursor = there; }
    } else if (mode === 0 && mouseButton === 1) {
      if (!this.cursor && there) {
        const take = Math.ceil(there.count / 2);
        this.cursor = item(there.name, take);
        put(slot, there.count === take ? null : item(there.name, there.count - take));
      } else if (this.cursor && (!there || (there.name === this.cursor.name && there.count < stackLimit(there)))) {
        put(slot, item(this.cursor.name, (there?.count ?? 0) + 1));
        this.cursor = this.cursor.count === 1 ? null : item(this.cursor.name, this.cursor.count - 1);
      }
    } else if (mode === 2) {
      const hotSlot = mouseButton === 40 ? 45 : 36 + mouseButton;
      put(slot, this.slots[hotSlot]);
      this.slots[hotSlot] = there;
    } else if (mode === 1 && there) {
      const start = slot < prefix ? (windowId === 0 ? 9 : prefix) : 0;
      const end = slot < prefix ? (windowId === 0 ? 45 : prefix + 36) : (craft ? 0 : prefix);
      if (!(craft && slot === 0)) {
        let rest = there;
        for (const merge of [true, false]) for (let i = start; i < end && rest; i++) if (Boolean(get(i)) === merge) rest = add(i, rest);
        put(slot, rest);
      }
    } else if (mode !== 1) {
      assert.fail(`Fixture does not model window click mode ${mode}`);
    }
    if (craft) local[0] = this.resultFor(local, size);
    const after = this.windowSlots(windowId);
    const stateId = ++this.windowRevision;
    for (let i = 0; i < after.length; i++) if (!sameItem(before[i], after[i])) {
      this.send('set_slot', { windowId, stateId, slot: i, item: wireItem(after[i]) });
    }
    this.send('set_slot', { windowId: -1, stateId, slot: -1, item: wireItem(this.cursor) });
  }

  _handleBucketUse(q) {
    this.send('acknowledge_player_digging', { sequenceId: q.sequence });
    const slot = q.hand === 1 ? 45 : 36 + this.hotbar;
    const held = this.slots[slot];
    if (!['bucket', 'water_bucket'].includes(held?.name)) return;
    const { yaw, pitch } = this.look;
    const a = yaw * Math.PI / 180, b = pitch * Math.PI / 180;
    const dir = p(-Math.sin(a) * Math.cos(b), -Math.sin(b), Math.cos(a) * Math.cos(b));
    const e = this.eye();
    let previous;
    for (let d = 0; d <= 4.6; d += 0.025) {
      const at = p(Math.floor(e.x + d * dir.x), Math.floor(e.y + d * dir.y), Math.floor(e.z + d * dir.z));
      const block = this.block(at);
      if (held.name === 'bucket' && block === 'water' && this.stateAt(at) === data.blocksByName.water.minStateId) {
        this.setBlock(at, 'air');
        this.setSlot(slot, 'water_bucket', 1);
        return;
      }
      if (block !== 'air' && block !== 'water') {
        if (held.name === 'water_bucket' && previous && this.block(previous) === 'air') {
          this.setBlock(previous, 'water', data.blocksByName.water.minStateId);
          this.setSlot(slot, 'bucket', 1);
        }
        return;
      }
      previous = at;
    }
  }

  onPacket(name, q) {
    if (Number.isFinite(q.yaw) && Number.isFinite(q.pitch)) this.look = { yaw: q.yaw, pitch: q.pitch };
    if (name === 'teleport_confirm') this.lastTeleportConfirmed = q.teleportId;
    if (name === 'position' || name === 'position_look') {
      if (this.lastTeleportConfirmed !== this.teleportId) return;
      this.pose = pos(q);
      this.path.push({ ...this.pose, tick: this.clockTicks, submerged: this.submerged(this.pose) });
    }
    if (name === 'client_command' && q.actionId === 'perform_respawn' && this.health === 0 && this.respawnAt) this.respawn(this.respawnAt);
    if (name === 'held_item_slot') {
      this.hotbar = q.slotId;
      return;
    }
    if (name === 'window_click') this.click(q);
    if (name === 'close_window') {
      if (this.window?.id === q.windowId) this.window = null;
      this.cursor = null;
      this.sendWindow(0);
    }
    if (name === 'block_dig') this.onDig(q);
    if (name === 'block_place') this.onUse(q);
    if (name === 'use_item' && this.buckets) this._handleBucketUse(q);
    if (name === 'use_entity' && q.mouse === 1) {
      const target = this.entities.get(q.target);
      if (target && target.kind !== 'player' && entityReachDistance(this.eye(), target) <= 3.05) {
        this.send('entity_status', { entityId: target.id, entityStatus: 2 });
        target.hits = (target.hits ?? 0) + 1;
        if (target.hits >= 3) this.removeEntity(target);
      }
    }
  }

  _consumeToolDurability() {
    if (!this.simulateDurability) return;
    const hand = 36 + this.hotbar;
    const held = this.slots[hand];
    if (!held) return;
    const meta = data.itemsByName[held.name];
    const maxDur = meta?.maxDurability;
    if (!Number.isInteger(maxDur) || maxDur <= 0) return;
    const nextDamage = (held.damage ?? 0) + 1;
    if (nextDamage >= maxDur) {
      this.toolsBroken++;
      this.setSlot(hand, held.name, 0);
    } else {
      this.setSlot(hand, held.name, held.count, nextDamage);
    }
  }

  onDig(q) {
    if (q.status === 3 || q.status === 4) {
      const hand = 36 + this.hotbar;
      const held = this.slots[hand];
      if (!held) return;
      const count = q.status === 3 ? held.count : 1;
      this._spawnDroppedFromPlayer(item(held.name, count));
      this.setSlot(hand, held.name, held.count - count, held.damage ?? null);
      return;
    }
    if (q.status > 2) return;
    this.send('acknowledge_player_digging', { sequenceId: q.sequence });
    const key = cellKey(q.location);
    if (q.status === 1) { this.dig = null; return; }
    const at = q.location, block = this.block(at);
    const center = p(at.x + 0.5, at.y + 0.5, at.z + 0.5);
    if (!block || ['air', 'water'].includes(block) || blockReachDistance(this.eye(), at) > 4.5) return;
    if (this.enforceLineOfSight && this.isOccluded3D(at)) {
      this.rejectedOccluded++;
      return;
    }
    if (q.status === 0) { this.dig = key; return; }
    if (this.dig !== key) return;
    this.dig = null;
    const mature = block === 'wheat' && this.stateAt(at) === data.blocksByName.wheat.minStateId + 7;
    this.setBlock(at, 'air', undefined, !this.omitBreakReceipt.delete(key));
    this._consumeToolDurability();
    if (block === 'sugar_cane') {
      let count = 1;
      for (let y = at.y + 1; this.block(p(at.x, y, at.z)) === 'sugar_cane'; y++) {
        this.setBlock(p(at.x, y, at.z), 'air');
        count++;
      }
      this.drop(center, 'sugar_cane', count);
      return;
    }
    const heldTool = this.slots[36 + this.hotbar]?.name ?? '';
    const defaultDrop = block === 'coal_ore'
      ? 'coal'
      : mature
        ? 'wheat'
        : block === 'crafting_table'
          ? 'crafting_table'
          : block === 'dirt'
            ? 'dirt'
            : block === 'cobblestone'
              ? 'cobblestone'
              : (block === 'furnace' && /_pickaxe$/.test(heldTool))
                ? 'furnace'
                : null;
    const drop = this.loot.get(key) ?? defaultDrop;
    if (drop) this.drop(center, drop);
    if (mature) this.drop(p(center.x + 0.05, center.y, center.z), 'wheat_seeds');
  }

  onUse(q) {
    this.send('acknowledge_player_digging', { sequenceId: q.sequence });
    const at = q.location, support = this.block(at), hand = q.hand === 1 ? 45 : 36 + this.hotbar, held = this.slots[hand];
    if (!support || support === 'air' || blockReachDistance(this.eye(), at) > 4.5) return;
    if (this.enforceLineOfSight && this.isOccluded3D(at)) {
      this.rejectedOccluded++;
      return;
    }
    if (support === 'crafting_table' || support === 'chest' || support === 'furnace' || support === 'smithing_table') {
      this.open(support, at);
      return;
    }
    if (support.endsWith('_door') && support !== 'iron_door') {
      const def = data.blocksByName[support];
      const curState = this.stateAt(at);
      // Decode current facing & open from stateId via block properties helper
      const props = {};
      if (def?.states) {
        let rem = curState - def.minStateId;
        for (let i = def.states.length - 1; i >= 0; i--) {
          const st = def.states[i];
          const vals = st.type === 'bool' ? ['true', 'false'] : (st.values ?? []);
          const num = st.num_values || vals.length || 1;
          props[st.name] = vals[rem % num];
          rem = Math.floor(rem / num);
        }
      }
      const nextOpen = props.open !== 'true';
      const lowerPos = props.half === 'upper' ? p(at.x, at.y - 1, at.z) : at;
      const upperPos = p(lowerPos.x, lowerPos.y + 1, lowerPos.z);
      this.setBlock(lowerPos, support, stateIdWithProps(support, { facing: props.facing ?? 'north', half: 'lower', open: nextOpen }));
      if (this.block(upperPos) === support) {
        this.setBlock(upperPos, support, stateIdWithProps(support, { facing: props.facing ?? 'north', half: 'upper', open: nextOpen }));
      }
      return;
    }
    const face = faces[q.direction];
    if (!held || !face) return;
    const target = p(at.x + face[0], at.y + face[1], at.z + face[2]);
    if (held.name === 'stone_hoe' && q.direction === 1 && ['grass_block', 'dirt'].includes(support) && this.block(target) === 'air') {
      this.setBlock(at, 'farmland');
      return;
    }
    const targetBlock = this.block(target);
    if (targetBlock !== 'air' && !(held.name === 'crafting_table' && targetBlock === 'grass')) return;
    const plant = held.name === 'wheat_seeds' && support === 'farmland' && q.direction === 1;
    if (!plant && !BUILD_PLACEABLE_RE.test(held.name)) return;
    if (plant) {
      this.setBlock(target, 'wheat');
      this.setSlot(hand, held.name, held.count - 1);
      return;
    }
    if (held.name.endsWith('_door')) {
      const upper = p(target.x, target.y + 1, target.z);
      if (this.block(upper) !== 'air') return;
      const facing = yawToCardinal(this.look.yaw);
      this.setBlock(target, held.name, stateIdWithProps(held.name, { facing, half: 'lower', open: false }));
      this.setBlock(upper, held.name, stateIdWithProps(held.name, { facing, half: 'upper', open: false }));
      this.setSlot(hand, held.name, held.count - 1);
      return;
    }
    if (held.name === 'torch') {
      const wallDirs = { 2: 'north', 3: 'south', 4: 'west', 5: 'east' };
      if (wallDirs[q.direction]) {
        this.setBlock(target, 'wall_torch', stateIdWithProps('wall_torch', { facing: wallDirs[q.direction] }));
      } else {
        this.setBlock(target, 'torch');
      }
      this.setSlot(hand, held.name, held.count - 1);
      return;
    }
    if (held.name.endsWith('_stairs')) {
      const facing = yawToCardinal(this.look.yaw);
      const half = (q.direction === 0 || (q.direction >= 2 && (q.cursorY ?? 0.25) > 0.5)) ? 'top' : 'bottom';
      this.setBlock(target, held.name, stateIdWithProps(held.name, { facing, half }));
      this.setSlot(hand, held.name, held.count - 1);
      return;
    }
    if (held.name.endsWith('_slab')) {
      const type = (q.direction === 0 || (q.direction >= 2 && (q.cursorY ?? 0.25) > 0.5)) ? 'top' : 'bottom';
      this.setBlock(target, held.name, stateIdWithProps(held.name, { type }));
      this.setSlot(hand, held.name, held.count - 1);
      return;
    }
    if (held.name.endsWith('_log')) {
      const axis = q.direction === 4 || q.direction === 5 ? 'x' : q.direction === 2 || q.direction === 3 ? 'z' : 'y';
      this.setBlock(target, held.name, stateIdWithProps(held.name, { axis }));
      this.setSlot(hand, held.name, held.count - 1);
      return;
    }
    this.setBlock(target, held.name);
    this.setSlot(hand, held.name, held.count - 1);
  }
}

export class BucketWireWorld extends ProtocolWorld {
  constructor(opts = {}) {
    super({ ...opts, buckets: true });
  }
}

export class CaveTripWorld extends ProtocolWorld {
  constructor(opts = {}) {
    super({ spawn: p(0.5, -56, 0.5), floor: -57, columns: [-1, 1, -1, 1], inventory: { raw_iron: 3, coal: 1 }, ...opts });
    for (let x = -5; x <= 25; x++) for (let z = -3; z <= 3; z++) {
      const floor = -57 + Math.min(8, Math.max(0, x));
      for (let y = -56; y <= floor; y++) this.setBlock(p(x, y, z), 'stone', undefined, false);
      if (x <= 5) this.setBlock(p(x, floor + 4, z), 'stone', undefined, false);
    }
    this.station = p(16, -48, 2);
    this.setBlock(this.station, 'furnace', undefined, false);
  }
}

export class DeepWaterWorld extends ProtocolWorld {
  constructor({ seabedY = 51, surfaceY = 62, spawn = p(0.5, 60.5, 0.5), columns = [-1, 1, -1, 1], ...opts } = {}) {
    super({ spawn, floor: seabedY, columns, ...opts });
    this.seabedY = seabedY;
    this.surfaceY = surfaceY;
    const stoneState = data.blocksByName.stone.defaultState;
    const waterState = data.blocksByName.water.minStateId;
    for (const { chunk } of this.columns.values()) {
      for (let dx = 0; dx < 16; dx++) {
        for (let dz = 0; dz < 16; dz++) {
          chunk.setBlockStateId(new Vec3(dx, seabedY, dz), stoneState);
          for (let y = seabedY + 1; y <= surfaceY; y++) {
            chunk.setBlockStateId(new Vec3(dx, y, dz), waterState);
          }
        }
      }
    }
  }
}

export class ForestObstacleWorld extends ProtocolWorld {
  constructor(opts = {}) {
    super({ spawn: p(0.5, 64, 0.5), floor: 63, columns: [-1, 2, -1, 1], ...opts });
    // Undulating 20m+ woodland with 1-block hills, oak trees (trunks + canopy) and low stone/dirt obstacles.
    for (let x = 4; x <= 19; x++) {
      for (let z = -5; z <= 5; z++) {
        if ((x >= 5 && x <= 8 && z >= -3 && z <= 3) || (x >= 13 && x <= 18 && z >= -4 && z <= 4)) {
          this.setBlock(p(x, 64, z), 'grass_block', undefined, false);
        }
      }
    }
    // Second ridge tier at x=15..17, z=-1..2 (climbable 1-block step up from y=64 to y=65)
    for (let x = 15; x <= 17; x++) {
      for (let z = -1; z <= 2; z++) {
        this.setBlock(p(x, 65, z), 'grass_block', undefined, false);
      }
    }
    const groundY = (x, z) => (this.block(p(x, 65, z)) === 'grass_block' ? 65 : this.block(p(x, 64, z)) === 'grass_block' ? 64 : 63);
    // Low stone boulders forcing detours without sealing the corridor
    for (const [bx, bz, h] of [[4, 0, 2], [9, 1, 2], [10, -1, 2], [12, 0, 2], [16, 0, 2], [18, 2, 2]]) {
      const gy = groundY(bx, bz);
      for (let dy = 1; dy <= h; dy++) this.setBlock(p(bx, gy + dy, bz), 'stone', undefined, false);
    }
    // Scattered oak trees with 3-block trunks and leaf canopy
    for (const [tx, tz] of [[6, 0], [8, -2], [11, 2], [14, -2], [17, -2], [19, -1]]) {
      const gy = groundY(tx, tz);
      for (let dy = 1; dy <= 3; dy++) this.setBlock(p(tx, gy + dy, tz), 'oak_log', undefined, false);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
          this.setBlock(p(tx + dx, gy + 4, tz + dz), 'oak_leaves', undefined, false);
        }
      }
    }
    this.goal = p(21.5, 64, 0.5);
  }
}

export async function protocolStack(world, opts = {}) {
  await world.listen();
  const waits = new Map();
  const monitor = createHook({
    init(id, type, _trigger, timer) {
      if (type === 'Timeout' && /[\\/]mineflayer[\\/]lib[\\/]promise_utils\.js:/.test(new Error().stack)) waits.set(id, timer);
    },
    destroy(id) { waits.delete(id); },
  }).enable();
  const profile = { name: 'local', username: 'GeminiOVO', auth: 'offline', version: VERSION, owners: [OWNER], ...world.endpoint };
  const body = new MineflayerAdapter({ createDriver: () => createMineflayerDriver(profile, { digConfirmTimeoutMs: 350 }) });
  const core = new DaemonCore({
    body,
    memoryDir: null,
    runner: opts.runner ?? new ScriptRunner({ overrideDir: null }),
    owners: new OwnerRegistry({ owners: [OWNER] }),
    profileMeta: { local: { owners: [OWNER], autoDefend: true } },
    ownerAck: false,
    ambientChat: false,
    ...opts,
  });
  return {
    world,
    body,
    core,
    get driver() { return body.driver; },
    close: async () => {
      try { await core.close(); }
      finally {
        try { await world.close(); }
        finally {
          monitor.disable();
          for (const timer of waits.values()) timer.unref();
        }
      }
    },
  };
}

function measureAdmission(core) {
  const context = new AsyncLocalStorage();
  const elapsed = [];
  const call = core.call.bind(core);
  const acquire = core.arbiter.acquire.bind(core.arbiter);
  core.call = (name, ...args) => (name === 'run_script' ? context.run(performance.now(), () => call(name, ...args)) : call(name, ...args));
  core.arbiter.acquire = (...args) => {
    const lease = acquire(...args);
    const started = context.getStore();
    if (args[2] === T.COGNITIVE_TASK && started !== undefined) elapsed.push(performance.now() - started);
    return lease;
  };
  return elapsed;
}

export async function openMcpFixture(world, opts = {}) {
  const stack = await protocolStack(world, opts);
  const admission = measureAdmission(stack.core);
  const secret = randomBytes(32);
  let http, client, bridge, lines;
  const input = new PassThrough(), output = new PassThrough(), pending = new Map();
  let bytes = 0, id = 0, cursor = 0, request = 0;
  const close = async () => {
    try { await bridge?.close(); await client?.close(); }
    finally {
      lines?.close();
      input.destroy();
      output.destroy();
      try { await http?.close(); } finally { await stack.close(); }
    }
  };
  try {
    http = await new PrivateHttpServer({ core: stack.core, secret, port: 0 }).listen();
    client = new DaemonClient({ port: http.port, secret, desktopCompact: true });
    output.on('data', (chunk) => { bytes += Buffer.byteLength(chunk); });
    lines = createInterface({ input: output });
    lines.on('line', (line) => {
      const reply = JSON.parse(line);
      if (!pending.has(reply.id)) return;
      pending.get(reply.id)(reply);
      pending.delete(reply.id);
    });
    bridge = new StdioMcpBridge({ client, desktopCompact: true }).start(lineTransport(input, output));
    const rpc = (method, params) => new Promise((ok) => {
      pending.set(++id, ok);
      input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
    const init = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'integration-fixture', version: '1' } });
    assert.ok(init.result, JSON.stringify(init));
    input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const call = async (name, args = {}) => {
      const frame = await rpc('tools/call', { name, arguments: args });
      assert.ok(frame.result?.content?.length && !frame.result.isError, JSON.stringify(frame));
      return JSON.parse(frame.result.content[0].text);
    };
    const events = async (wait_s = 0) => {
      const page = await call('get_events', { after: cursor, wait_s });
      cursor = page.next_cursor;
      return page;
    };
    const run = async (args, label = 'job') => {
      const submission = await call('run_script', {
        ...(typeof args === 'string' ? { code: args } : args),
        request_id: `${label}-${++request}`,
        processed_after: cursor,
      });
      if (submission.state !== 'running') return submission;
      for (;;) {
        const page = await events(45);
        const terminal = page.events.find((e) => e.type === 'job_finished' && e.job_id === submission.job_id);
        if (terminal) return terminal;
        if (page.gap) throw Error(`Receipt gap for ${label}`);
      }
    };
    const say = (text, seq) => call('say', { text, reply_to: seq, request_id: `reply-${++request}` });
    return { stack, call, events, run, say, close, admission, flushedBytes: () => bytes };
  } catch (err) {
    await close();
    throw err;
  }
}

export async function stderrStress(fixture, far, air, uncertain) {
  const { world } = fixture.stack;
  for (const at of far) world.setBlock(at, 'grass');
  world.setBlock(uncertain, 'grass');
  world.omitBreakReceipt.add(`${uncertain.x},${uncertain.y},${uncertain.z}`);
  await until(() => fixture.stack.driver.rawBlock(uncertain)?.name === 'grass', 'stress block packets');
  const stress = await fixture.run(`const expect={reach:0,air:0};
for(const pos of ${JSON.stringify(far)}){
  const d=await mc.dig({pos,autoApproach:false});
  if(d.reason==='out_of_reach')expect.reach++;
}
for(const pos of ${JSON.stringify(air)}){
  const d=await mc.dig({pos,autoApproach:false});
  if(d.reason==='air')expect.air++;
}
const final=await mc.dig({pos:${JSON.stringify(uncertain)},autoApproach:false,timeoutMs:1000});
return {...expect,final};`, 'stderr-stress');
  assert.equal(stress.returned?.reach, 80, JSON.stringify(stress));
  assert.equal(stress.returned?.air, 21, JSON.stringify(stress));
  assert.equal(stress.returned?.final?.effects, 'unknown', JSON.stringify(stress));
  assert.match(stress.stderr ?? '', /"effects":"unknown"|UNCONFIRMED_EFFECT/);
  return stress;
}

export const point = p;
