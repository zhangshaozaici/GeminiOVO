import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

import { EFFECT_CERTAINTY as FX, ERROR_CODES as E, validateCapabilityArgs } from '../../dist/contracts/index.js';
import {
  buildEnchantSignature, computeItemNbtHash, enchantScore, extractItemDurability,
  isHighValueEnchanted, makeItemRef, sameItemRefIdentity, selectBestItemByRef, verifyItemRef,
} from '../../dist/body/inventory/item-ref.js';
import {
  PlayerSlots, diffSlotSnapshots, extractItemDamage, extractItemEnchants, handSlot,
  heldToolSnapshot, isCompatibleHeldTool, mapPlayerSetSlot, playerWindowSlot, safeDroppedItem, toUpdateSlotItem,
} from '../../dist/body/inventory/player-slots.js';
import {
  canInventoryFitItem, cloneNormalizedSlots, freeStorageFor, itemVariantKey, normalizeSlots,
  planDiscardCorridor, planRoomClear, resolveMaxStackSize, sanitizeCustomName, simulateCraft,
} from '../../dist/body/inventory/capacity.js';
import { planMinimalDropClicks, planMinimalMoveClicks } from '../../dist/body/inventory/window-clicks.js';
import { ContainerMemory } from '../../dist/body/inventory/container-memory.js';
import { createPickupController, dropApproachKey, projectDropTarget } from '../../dist/body/inventory/pickup.js';
import { decodeSlotStack, sameStack } from '../../dist/body/inventory/window-transport.js';
import { shouldInvalidateContainerMemory } from '../../dist/body/protocol/bot-event-bridge.js';
import { TerrainView, blockProperties, key } from '../../dist/body/navigation/terrain.js';
import { createMineflayerDriver } from '../../dist/body/mineflayer-driver.js';
import { MineflayerAdapter } from '../../dist/body/mineflayer-adapter.js';
import { executeWindow, inspectWindow } from '../../dist/body/v5/window-executor.js';
import { executeUse } from '../../dist/body/v5/use-executor.js';
import { buildFullCombatKit } from '../../dist/body/combat/defense-adapter.js';
import { runCombatEncounter } from '../../dist/body/combat/encounter.js';
import { loadPlaybookRuntime } from '../../dist/runner/playbook-loader.js';
import { TacticalContext } from '../../dist/body/world/tactical-context.js';

const require = createRequire(import.meta.url);
const mcData = require('minecraft-data')('1.20.1');
const Item = require('prismarine-item')('1.20.1');

const profile = { name: 'local', host: '127.0.0.1', port: 'auto-lan', version: '1.20.1', username: 'GeminiOVO', auth: 'offline' };
const endpoint = { host: '127.0.0.1', port: 43210 };
const absent = Object.freeze({ present: false });
const turn = () => new Promise((r) => setImmediate(r));

class Point {
  constructor(x, y, z) { Object.assign(this, { x, y, z }); }
  offset(dx, dy, dz) { return new Point(this.x + dx, this.y + dy, this.z + dz); }
  distanceTo(p) { return Math.hypot(this.x - p.x, this.y - p.y, this.z - p.z); }
  minus(p) { return this.offset(-p.x, -p.y, -p.z); }
  dot(p) { return this.x * p.x + this.y * p.y + this.z * p.z; }
}
const pos = (x, y, z) => new Point(x, y, z);
const itemId = (name) => mcData.itemsByName[name].id;
const stack = (name, count = 1, nbtData = null) => ({ present: true, itemId: itemId(name), itemCount: count, ...(nbtData ? { nbtData } : {}) });
const emitSlot = (bot, slotIdx, item, windowId = 0) => bot._client.emit('set_slot', { windowId, slot: slotIdx, item });
const emitContents = (bot, entries = {}, windowId = 0, size = 46, carriedItem = absent) =>
  bot._client.emit('window_items', { windowId, items: Array.from({ length: size }, (_, i) => entries[i] ?? absent), ...(carriedItem !== undefined ? { carriedItem } : {}) });
const ctx = (epoch = 1, extra = {}) => { const c = new AbortController(); return { epoch, signal: c.signal, guard: () => c.signal.throwIfAborted(), cancel: () => c.abort(), ...extra }; };
const stateIdFor = (name, props = {}) => {
  const def = mcData.blocksByName[name], entries = Object.entries(props);
  if (!entries.length) return def.defaultState;
  for (let s = def.minStateId; s <= def.maxStateId; s++) if (entries.every(([k, v]) => blockProperties(def, s)[k] === v)) return s;
  return def.defaultState;
};
function makeBot() {
  const bot = new EventEmitter(), cells = new Map(), keys = new Set(), writes = [];
  bot._client = new EventEmitter();
  Object.assign(bot, {
    registry: mcData, username: 'GeminiOVO', players: { Alice: { uuid: 'a-uuid' } },
    game: { dimension: 'overworld', gameMode: 'survival' },
    entity: { id: 1, position: pos(0.5, 64, 0.5), velocity: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, height: 1.8, width: 0.6, eyeHeight: 1.62, onGround: true, effects: {} },
    entities: {}, food: 20, health: 20, quickBarSlot: 0, heldItem: null, currentWindow: null, usingHeldItem: false, cells, keys, writes,
    inventory: { id: 0, slots: Array(46).fill(null), selectedItem: null, inventoryStart: 9, inventoryEnd: 45, emptySlotCount: () => 35 },
    setBlock(p, name, props = {}) {
      if (name === null) { cells.set(key(p), null); return; }
      const sid = stateIdFor(name, props), def = mcData.blocksByName[name];
      cells.set(key(p), { name, type: def.id, stateId: sid, position: pos(p.x, p.y, p.z), properties: blockProperties(def, sid), boundingBox: def.boundingBox ?? 'block' });
    },
    blockAt(p) {
      const k = key(p); if (cells.has(k)) return cells.get(k);
      const name = p.y < 64 ? 'stone' : 'air', def = mcData.blocksByName[name];
      return { name, type: def.id, stateId: def.defaultState, position: pos(p.x, p.y, p.z), properties: {}, boundingBox: name === 'stone' ? 'block' : 'empty' };
    },
    canSeeBlock: () => true, canDigBlock: () => true,
    look: async (yaw, pitch) => { bot.entity.yaw = yaw; bot.entity.pitch = pitch; },
    lookAt: async (pt) => { const dx = pt.x - bot.entity.position.x, dy = pt.y - (bot.entity.position.y + bot.entity.eyeHeight), dz = pt.z - bot.entity.position.z; bot.entity.yaw = Math.atan2(-dx, -dz); bot.entity.pitch = Math.atan2(dy, Math.hypot(dx, dz)); },
    setQuickBarSlot(s) { bot.quickBarSlot = s; bot.heldItem = bot.inventory.slots[36 + s] ?? null; writes.push({ type: 'held_item_slot', data: { slotId: s } }); },
    equip(item) { bot.heldItem = item; }, setControlState(k, v) { if (v) keys.add(k); else keys.delete(k); },
    clearControlStates() { keys.clear(); }, stopDigging() {}, end() { bot.ended = true; },
    swingArm() { writes.push({ type: 'arm_animation' }); }, chat(line) { writes.push({ type: 'chat', data: line }); },
    setSlot(slotIdx, name, count = 1, nbtData = null, windowId = 0) {
      if (windowId === 0) {
        bot.inventory.slots[slotIdx] = name ? { name, type: itemId(name), slot: slotIdx, count, nbt: nbtData } : null;
        if (slotIdx === 36 + bot.quickBarSlot) bot.heldItem = bot.inventory.slots[slotIdx];
      }
      emitSlot(bot, slotIdx, name ? stack(name, count, nbtData) : absent, windowId);
    },
  });
  bot._client.write = (type, data) => { writes.push({ type, data }); return true; };
  return bot;
}
const makeDriver = (t, opts = {}) => { const bot = makeBot(), d = createMineflayerDriver(profile, { resolveEndpoint: async () => endpoint, createBotImpl: () => bot, loadPathfinder() {}, ...opts }); t.after(() => d.disconnect()); return { bot, d }; };
const readyDriver = async (t, opts = {}) => { const f = makeDriver(t, opts); await f.d.connect(1); emitContents(f.bot); f.bot.emit('spawn'); await f.d.waitForSpawn(1); return f; };
const readyAdapter = async (t, aOpts = {}, dOpts = {}) => { const { bot, d } = makeDriver(t, dOpts), body = new MineflayerAdapter({ createDriver: () => d, ...aOpts }); await body.connect('local', 1); emitContents(bot); bot.emit('spawn'); await body.waitForSpawn(1); return { bot, d, body }; };
const makeFullStorage = (fill = { name: 'stone', count: 64 }, ov = {}) => {
  const slots = new Map();
  for (let s = 9; s <= 44; s++) if (Object.hasOwn(ov, s)) { if (ov[s] !== null) slots.set(s, { ...ov[s] }); } else if (fill) slots.set(s, { ...fill });
  return slots;
};
const createTerrain = (ov = {}, floorY = 63) => {
  const voxels = new Map(Object.entries(ov).map(([k, v]) => [k, typeof v === 'string' ? { name: v } : v]));
  const blockAt = (p) => voxels.get(key({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) })) ?? (Math.floor(p.y) <= floorY ? { name: 'stone' } : { name: 'air' });
  return new TerrainView({ blockAt, rawBlock: blockAt });
};
function openFakeContainer(bot, { id, type = 'minecraft:generic_9x3', title = 'Chest', invStart = 27, total = 63, items = {}, extra = {} }) {
  const win = { id, type, title, inventoryStart: invStart, inventoryEnd: total, slots: Array(total).fill(null), selectedItem: null, close: () => { bot.currentWindow = null; bot.emit('windowClose', win); }, ...extra };
  const wireItems = Array.from({ length: total }, () => absent);
  for (const [k, sp] of Object.entries(items)) { const i = Number(k); win.slots[i] = { name: sp.name, count: sp.count }; wireItems[i] = stack(sp.name, sp.count, sp.nbtData); }
  bot._client.emit('open_window', { windowId: id, inventoryType: 2, windowTitle: title });
  bot.currentWindow = win; bot.emit('windowOpen', win);
  bot._client.emit('window_items', { windowId: id, items: wireItems, carriedItem: absent });
  return win;
}

// 1. item-ref.js & B2 contracts
test('item-ref distinguishes enchant/durability, validates all failure modes, selects best stack, and enforces B2 contracts', () => {
  const silk = { name: 'diamond_pickaxe', count: 1, slot: 36, damage: 10, enchants: [{ name: 'silk_touch', lvl: 1 }, { name: 'efficiency', lvl: 4 }] };
  const fortune = { name: 'diamond_pickaxe', count: 1, slot: 37, damage: 10, enchants: [{ name: 'fortune', lvl: 3 }, { name: 'efficiency', lvl: 4 }] };
  const worn = { ...silk, damage: 25 };
  const nbtEnch = { name: 'iron_sword', count: 1, slot: 38, nbt: { Damage: 5, Enchantments: [{ id: 'minecraft:sharpness', lvl: 2 }] } };

  const refSilk = makeItemRef(silk, { epoch: 2, containerRev: 7, windowId: 0, slot: 36, registryData: mcData });
  const refFortune = makeItemRef(fortune, { epoch: 2, containerRev: 7, windowId: 0, slot: 37, registryData: mcData });
  assert.deepEqual([makeItemRef(null), computeItemNbtHash(null), extractItemDurability(null), extractItemDurability({ name: 'stick', count: 1 })], [null, '', null, null]);
  assert.deepEqual(extractItemDurability(silk, mcData), { used: 10, max: 1561, remaining: 1551 });
  assert.deepEqual([refSilk.enchantSig, refFortune.enchantSig, buildEnchantSignature(nbtEnch), buildEnchantSignature({ name: 'stick', count: 4 })], ['efficiency:4,silk_touch:1', 'efficiency:4,fortune:3', 'sharpness:2', '']);
  assert.notEqual(refSilk.nbtHash, refFortune.nbtHash);
  assert.deepEqual([sameItemRefIdentity(refSilk, { ...refSilk, slot: 9 }), sameItemRefIdentity(refSilk, refFortune), sameItemRefIdentity(refSilk, null)], [true, false, false]);

  assert.equal(verifyItemRef(refSilk, silk, { epoch: 2, containerRev: 7, windowId: 0, slot: 36, registryData: mcData }).ok, true);
  for (const [ref, live, opts, want] of [
    [null, silk, {}, 'item_ref_invalid'], [refSilk, silk, { epoch: 3, containerRev: 7, windowId: 0, slot: 36 }, 'item_ref_epoch_stale'],
    [refSilk, silk, { epoch: 2, containerRev: 8, windowId: 0, slot: 36 }, 'item_ref_rev_stale'], [refSilk, silk, { epoch: 2, containerRev: 7, windowId: 1, slot: 36 }, 'item_ref_window_stale'],
    [refSilk, silk, { epoch: 2, containerRev: 7, windowId: 0, slot: 37 }, 'item_ref_slot_mismatch'], [refSilk, null, { epoch: 2, containerRev: 7, windowId: 0, slot: 36 }, 'item_ref_slot_empty'],
    [refSilk, { name: 'stick', count: 1 }, { epoch: 2, containerRev: 7, windowId: 0, slot: 36 }, 'item_ref_mismatch'], [refSilk, fortune, { epoch: 2, containerRev: 7, windowId: 0, slot: 36 }, 'item_ref_mismatch'],
    [refSilk, worn, { epoch: 2, containerRev: 7, windowId: 0, slot: 36 }, 'item_ref_mismatch'], [{ ...refSilk, nbtHash: '000000000000' }, silk, { epoch: 2, containerRev: 7, windowId: 0, slot: 36 }, 'item_ref_mismatch'],
  ]) assert.equal(verifyItemRef(ref, live, opts).reason, want);
  const bestEnch = selectBestItemByRef([{ slot: 36, item: silk }, { slot: 37, item: fortune }, { slot: 38, item: { name: 'diamond_pickaxe', count: 1, damage: 1559 } }], { preferredEnchants: { fortune: 40 }, minRemainingDurability: 50, registryData: mcData, epoch: 2, containerRev: 7 });
  const plainPick = { name: 'diamond_pickaxe', count: 1, damage: 0 };
  const unench = selectBestItemByRef([{ slot: 36, item: silk }, { slot: 39, item: plainPick }], { preferUnenchanted: true, predicate: (it) => it.name === 'diamond_pickaxe', registryData: mcData });
  assert.deepEqual([bestEnch.slot, unench.slot, isHighValueEnchanted(silk), isHighValueEnchanted(plainPick), enchantScore({ name: 'stick', enchants: [{ name: 'custom_ench', lvl: 2 }] })], [37, 39, true, false, 10]);
  assert.ok(enchantScore(fortune) > enchantScore({ name: 'stick', count: 1 }));
  const sampleRef = { epoch: 1, containerRev: 3, windowId: 0, slot: 36, itemId: 'diamond_sword', durability: 0, enchantSig: 'sharpness:5', nbtHash: 'abcdef012345' };
  assert.deepEqual([
    validateCapabilityArgs('mc.equip', { itemRef: sampleRef, destination: 'hand' }).itemRef.itemId,
    validateCapabilityArgs('mc.window', { action: 'inspect_slots' }).action,
    validateCapabilityArgs('mc.window', { action: 'slot_options', slot: 1, item: 'coal' }).slot,
    validateCapabilityArgs('mc.window', { action: 'place_recipe', item: 'stick', count: 1, recipe: ['oak_planks', null, 'oak_planks', null] }).recipe.length,
    validateCapabilityArgs('mc.use', { via: 'held', itemRef: sampleRef, prep: [{ op: 'equip', itemRef: sampleRef }, { op: 'aim', point: { x: 1, y: 65, z: 2 } }] }).prep.length,
    validateCapabilityArgs('mc.attack', { target: 'zombie', itemRef: sampleRef, prep: [{ op: 'offhand', item: 'shield' }, { op: 'shield', active: true }] }).prep[0].destination,
  ], ['diamond_sword', 'inspect_slots', 1, 4, 2, 'off-hand']);
});

// 2. B2 window inspect_slots/place_recipe, mc.use/CombatEncounter prep aborts, combat kit durability, craft->place_recipe fallback
test('B2 window inspect_slots/place_recipe, mc.use/CombatEncounter prep aborts, and produce craft->place_recipe fallback', async () => {
  const makeWinDriver = ({ windowType = null, windowSlots = 46, invStart = 9, playerItems = new Map() } = {}) => {
    const slotsMap = new Map(playerItems), craftMap = new Map(), isPlayer = !windowType;
    const currentWindow = isPlayer ? null : { id: 5, type: windowType, title: windowType, inventoryStart: invStart, selectedItem: null, slots: Array.from({ length: windowSlots }, (_, i) => (i < invStart ? null : (slotsMap.get(9 + i - invStart) ?? null))) };
    const invArr = Array.from({ length: 46 }, (_, i) => (i <= 4 ? (craftMap.get(i) ?? null) : (slotsMap.get(i) ?? null)));
    const drv = {
      epoch: 4, data: mcData, clicks: [], suppressOutput: false,
      session: {
        playerCursor: null, slotReceipt: 0, ended: false,
        bot: {
          currentWindow, inventory: { slots: invArr, selectedItem: null },
          clickWindow: (s, b, m) => {
            drv.clicks.push({ s, b, m });
            if (s === 0 && m === 1 && craftMap.get(0)) {
              const out = craftMap.get(0); craftMap.delete(0); invArr[0] = null;
              for (let g = 1; g <= 4; g++) { const c = craftMap.get(g); if (c) { if (c.count <= 1) { craftMap.delete(g); invArr[g] = null; } else c.count--; } }
              for (let i = 9; i <= 44; i++) if (!slotsMap.get(i)) { const st = { name: out.name, count: out.count, slot: i }; slotsMap.set(i, st); invArr[i] = st; break; }
              drv.ledger.seq++; drv.session.slotReceipt++;
            }
            return true;
          },
        },
      },
      ledger: { seq: 12, windowGeneration: 1, inventoryStateStale: false, slots: slotsMap, craftingSlots: craftMap, armorSlots: new Map(), current: isPlayer ? null : { properties: new Map(), containerSlots: Array(invStart).fill(null), cursor: null }, item: (i) => (i <= 4 ? (craftMap.get(i) ?? null) : (slotsMap.get(i) ?? null)) },
      operation: (_c, fn) => fn({ bot: drv.session.bot, epoch: drv.epoch, signal: null, guard: () => {}, wait: (p) => Promise.resolve(p), markDispatched: () => {}, markFirstInput: () => {}, mutationRecord: null }),
      inventoryWindow: () => ({ initialized: () => true, valid: () => true, cursor: () => null, sent: false, slot: (i) => (isPlayer ? (i <= 4 ? (craftMap.get(i) ?? null) : (slotsMap.get(i) ?? null)) : (i < invStart ? null : (slotsMap.get(9 + i - invStart) ?? null))) }),
      inventoryEvidence: async (_s, pred) => Boolean(pred()), inventoryReady: async () => true, inventoryWaitMs: () => 200,
      async moveInventoryStack(_s, from, to, count) {
        const src = slotsMap.get(from);
        if (src.count === count) { slotsMap.delete(from); invArr[from] = null; } else src.count -= count;
        const placed = { name: src.name, count, slot: to }; craftMap.set(to, placed); invArr[to] = placed;
        if (!drv.suppressOutput && craftMap.get(1)?.name === 'oak_planks' && craftMap.get(3)?.name === 'oak_planks') { const out = { name: 'stick', count: 4, slot: 0 }; craftMap.set(0, out); invArr[0] = out; }
        drv.ledger.seq++; drv.session.slotReceipt++;
      },
    };
    return drv;
  };
  const fDrv = makeWinDriver({ windowType: 'minecraft:furnace', windowSlots: 39, invStart: 3, playerItems: new Map([[9, { name: 'coal', count: 8, slot: 9 }]]) });
  const ins = await executeWindow(fDrv, { action: 'inspect_slots' });
  assert.deepEqual([ins.status, ins.zones.input, ins.zones.fuel, ins.zones.output], ['ok', [0], [1], [2]]);
  assert.deepEqual([(await executeWindow(fDrv, { action: 'slot_options', slot: 1 })).matchingPlayerSlots[0].name, (await executeWindow(fDrv, { action: 'slot_options', slot: 2 })).takeOnly], ['coal', true]);
  const coalRef = inspectWindow(fDrv).playerSlots.find((s) => s.name === 'coal').itemRef;
  fDrv.ledger.seq++;
  const staleClick = await executeWindow(fDrv, { action: 'click', slot: coalRef.slot, itemRef: coalRef });
  assert.deepEqual([staleClick.status, staleClick.reason, fDrv.clicks.length], ['blocked', 'item_ref_rev_stale', 0]);
  const crafted = await executeWindow(makeWinDriver({ playerItems: new Map([[9, { name: 'oak_planks', count: 4, slot: 9 }]]) }), { action: 'place_recipe', item: 'stick', count: 1, useTable: false });
  assert.deepEqual([crafted.status, crafted.effects, crafted.crafted, crafted.consumed.oak_planks], ['ok', FX.CONFIRMED, 4, 2]);
  const badDrv = makeWinDriver({ playerItems: new Map([[9, { name: 'oak_planks', count: 4, slot: 9 }]]) }); badDrv.suppressOutput = true;
  const failed = await executeWindow(badDrv, { action: 'place_recipe', item: 'stick', count: 1, useTable: false });
  assert.deepEqual([failed.status, failed.reason, failed.crafted], ['blocked', 'recipe_output_not_confirmed', 0]);

  let activated = 0;
  const mockDrv = {
    epoch: 1, data: mcData, stopGeneration: 0,
    ledger: { seq: 5, item: (s) => (s === 36 ? { name: 'water_bucket', count: 1, slot: 36 } : null), slotRevision: () => 5 },
    session: { bot: { quickBarSlot: 0, heldItem: { name: 'water_bucket', count: 1, slot: 36 }, entity: { position: { x: 0, y: 64, z: 0, distanceTo: () => 3 }, yaw: 0, pitch: 0, attributes: {} }, entities: {}, game: { dimension: 'overworld' }, inventory: { slots: Array.from({ length: 46 }, (_, i) => (i === 36 ? { name: 'water_bucket', count: 1, slot: 36 } : null)) }, activateItem: () => { activated++; } } },
    terrain: () => ({}), operation: (_c, fn) => fn({ bot: mockDrv.session.bot, epoch: 1, guard: () => {}, signal: null, wait: (p) => Promise.resolve(p), isReflex: false }),
    executePrepSteps: async (_op, prep) => ({ ok: false, status: 'blocked', reason: prep[0]?.op === 'shield' ? 'missing_shield' : 'item_ref_rev_stale', prepFailedStep: 0, effects: FX.CONFIRMED, dispatch: 'notSent', mutated: false }),
    authoritativeItems: () => [],
  };
  const useRes = await executeUse(mockDrv, { via: 'held', prep: [{ op: 'shield', active: true }] });
  const staleSword = { epoch: 1, containerRev: 1, windowId: 0, slot: 36, itemId: 'diamond_sword', durability: 0, enchantSig: '', nbtHash: '1234' };
  const atkRes = await runCombatEncounter(mockDrv, { bot: mockDrv.session.bot, epoch: 1, guard: () => {}, signal: null, isReflex: false, stopGeneration: 0 }, { target: 'zombie', itemRef: staleSword });
  assert.deepEqual([useRes.status, useRes.reason, useRes.prepFailedStep, activated, atkRes.status, atkRes.reason, atkRes.hits, atkRes.dispatch], ['blocked', 'missing_shield', 0, 0, 'blocked', 'item_ref_rev_stale', 0, 'notSent']);
  assert.equal(buildFullCombatKit({ items: [{ name: 'diamond_sword', slot: 36, count: 1, durabilityUsed: 1559, maxDurability: 1561, enchants: [{ name: 'sharpness', lvl: 5 }] }, { name: 'diamond_sword', slot: 37, count: 1, durabilityUsed: 10, maxDurability: 1561 }] }).bestWeapon?.slot, 37);

  const calls = []; let sticks = 0, planks = 4;
  const mc = {
    window: async (args) => { calls.push(args.action); if (args.action === 'craft') return { status: 'blocked', dispatch: 'notSent', effects: FX.CONFIRMED, reason: 'no_recipe' }; planks -= 2; sticks += 4; return { status: 'ok', effects: FX.CONFIRMED, crafted: 4 }; },
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 }, health: 20, food: 20, emptySlots: 30, inventory: { oak_planks: planks, ...(sticks ? { stick: sticks } : {}) }, equipment: {}, nearby: [] }),
    find: async (args) => (args?.kind === 'recipes' ? { recipes: [{ item: 'stick', yield: 4, requiresTable: false, ingredients: { oak_planks: 2 } }] } : []),
  };
  assert.equal((await runInNewContext(loadPlaybookRuntime({ overrideDir: null, playbook: 'produce' }).preloadCode).run('produce', { mode: 'craft', item: 'stick', count: 4 }, { mc })).status, 'ok');
  assert.deepEqual(calls, ['craft', 'place_recipe']);
});

// 3. capacity.js: itemVariantKey, normalizeSlots, simulateCraft, discard corridors & room-clear
test('capacity handles itemVariantKey parity, slot normalization, simulateCraft overflows, and discard corridor/room-clear rules', () => {
  assert.equal(itemVariantKey(null), null);
  assert.equal(itemVariantKey({ name: 'cobblestone', count: 16, nbt: null }), itemVariantKey({ name: 'cobblestone', count: 5, nbt: { type: 'compound', value: {} } }));
  const pA = itemVariantKey({ name: 'potion', nbt: { Potion: 'minecraft:healing', Custom: 1 } });
  assert.equal(pA, itemVariantKey({ name: 'potion', nbt: { Custom: 1, Potion: 'minecraft:healing' } }));
  assert.notEqual(pA, itemVariantKey({ name: 'potion', nbt: { Potion: 'minecraft:swiftness', Custom: 1 } }));
  assert.notEqual(itemVariantKey({ name: 'iron_pickaxe', durability: 250 }), itemVariantKey({ name: 'iron_pickaxe', durability: 100 }));
  assert.notEqual(itemVariantKey({ name: 'enchanted_book', enchants: [{ name: 'sharpness', lvl: 5 }] }), itemVariantKey({ name: 'enchanted_book', enchants: [{ name: 'efficiency', lvl: 5 }] }));
  assert.notEqual(itemVariantKey({ name: 'oak_planks', customName: 'Trim' }), itemVariantKey({ name: 'oak_planks' }));

  const sword = new Item(itemId('diamond_sword'), 1);
  sword.enchants = [{ name: 'sharpness', lvl: 5 }, { name: 'unbreaking', lvl: 3 }]; sword.durabilityUsed = 25; sword.customName = '{"text":"Excalibur"}';
  const decodedSword = { name: sword.name, count: sword.count, nbt: sword.nbt };
  assert.equal(itemVariantKey(sword), itemVariantKey(decodedSword));
  assert.equal(normalizeSlots([{ ...decodedSword, slot: 9 }], mcData).storage.get(9).variantKey, itemVariantKey(sword));
  const book = new Item(itemId('enchanted_book'), 1); book.enchants = [{ name: 'mending', lvl: 1 }];
  assert.equal(itemVariantKey(book), itemVariantKey({ name: book.name, count: book.count, nbt: book.nbt }));

  const ps = new PlayerSlots();
  ps.armorSlots.set(5, { name: 'iron_helmet', count: 1, nbt: null }); ps.slots.set(45, { name: 'shield', count: 1, nbt: null });
  ps.slots.set(36, { name: 'oak_log', count: 10, nbt: null }); ps.slots.set(9, { name: 'cobblestone', count: 32, nbt: null });
  const normPs = normalizeSlots(ps, mcData);
  assert.deepEqual([normPs.storage.size, normPs.armor.size, normPs.offhand?.name], [2, 1, 'shield']);
  assert.equal(normalizeSlots(normPs, mcData).storage.size, 2);
  assert.equal(normalizeSlots({ slots: { 9: { name: 'stone', count: 4 } }, armorSlots: { 5: { name: 'iron_helmet', count: 1 } } }, mcData).armor.size, 1);
  assert.equal(normalizeSlots({ 9: { name: 'dirt', count: 3 } }, mcData).storage.get(9).count, 3);
  assert.equal(normalizeSlots(null).storage.size, 0);
  const cloned = cloneNormalizedSlots(normPs); cloned.storage.get(9).count = 1; assert.equal(normPs.storage.get(9).count, 32);

  assert.deepEqual(['iron_pickaxe', 'potion', 'bucket', 'cobblestone', 'snowball'].map((n) => resolveMaxStackSize(n, mcData)), [1, 1, 16, 64, 16]);
  assert.equal(resolveMaxStackSize('unknown_mod_item', null), 64);

  const full = makeFullStorage({ name: 'stone', count: 64 });
  const partial = makeFullStorage({ name: 'stone', count: 64 }, { 12: { name: 'cobblestone', count: 50 } });
  assert.deepEqual([
    canInventoryFitItem(full, { name: 'dirt', count: 1 }, mcData),
    canInventoryFitItem(partial, { name: 'cobblestone', count: 10 }, mcData),
    canInventoryFitItem(partial, { name: 'cobblestone', count: 15 }, mcData),
    canInventoryFitItem(partial, 'stone_pickaxe', mcData),
    freeStorageFor(partial, { name: 'cobblestone', count: 1 }, mcData),
    freeStorageFor(partial, { name: 'dirt', count: 1 }, mcData),
  ], [false, true, false, false, 14, 0]);

  const simFree = simulateCraft(makeFullStorage({ name: 'stone', count: 64 }, { 9: { name: 'oak_log', count: 1 } }), { cost: { oak_log: 1 }, item: 'oak_planks', yield: 4, count: 1 });
  assert.deepEqual([simFree.ok, simFree.craftableCount, simFree.producedCount, simFree.emptyBefore, simFree.emptyAfter, simFree.afterSlots.storage.get(9)?.name], [true, 1, 4, 0, 0, 'oak_planks']);
  const simSword = simulateCraft(makeFullStorage({ name: 'stone', count: 64 }, { 9: { name: 'oak_planks', count: 32 }, 10: { name: 'stick', count: 32 }, 44: null }), { cost: { oak_planks: 2, stick: 1 }, item: 'wooden_sword', yield: 1, count: 3 });
  assert.deepEqual([simSword.ok, simSword.partial, simSword.craftableCount, simSword.stoppedAtBatch, simSword.reason], [false, true, 1, 2, 'inventory_full']);
  const simBucket = simulateCraft(makeFullStorage({ name: 'stone', count: 64 }, { 9: { name: 'honey_bottle', count: 12 }, 10: { name: 'honey_block', count: 1 }, 11: { name: 'bucket', count: 16 }, 44: null }), { cost: { honey_bottle: 4 }, item: 'honey_block', yield: 1, returns: { bucket: 16 }, count: 2 });
  assert.deepEqual([simBucket.ok, simBucket.craftableCount, simBucket.stoppedAtBatch, simBucket.afterSlots.storage.get(44)?.count], [false, 1, 2, 16]);
  assert.equal(simulateCraft(full, { cost: { diamond: 1 }, item: 'diamond_block', yield: 1, count: 1 }).reason, 'insufficient_materials');
  assert.throws(() => simulateCraft(full, { cost: { oak_log: -1 }, item: 'oak_planks', yield: 4, count: 1 }), { code: E.BAD_ARGUMENT });

  const origin = { x: 0.5, y: 64, z: 0.5 }, openTerrain = createTerrain();
  const rear = planDiscardCorridor(openTerrain, origin, { avoidHeading: { x: 1, z: 0 } });
  assert.deepEqual([rear.throwDir, rear.throwAim.y], [{ dx: -1, dz: 0 }, 64 + 1.62]);
  const lateral = planRoomClear({ ledger: makeFullStorage({ name: 'cobblestone', count: 64 }), terrain: createTerrain({ '-1,64,0': 'stone', '-1,65,0': 'stone' }), pos: origin, workHeading: { x: 1, z: 0 }, requireStepAway: true });
  assert.deepEqual([lateral.ok, lateral.throwDir.dx], [true, 0]);

  const oneEast = { '2,64,0': 'stone', '2,65,0': 'stone' };
  for (const [dx, dz] of [[-1, 0], [0, 1], [0, -1]]) { oneEast[`${dx},64,${dz}`] = 'stone'; oneEast[`${dx},65,${dz}`] = 'stone'; }
  assert.equal(planDiscardCorridor(createTerrain(oneEast), origin).throwAim.y, 64 + 1.62 + 0.35);
  assert.equal(planDiscardCorridor(createTerrain({ ...oneEast, '0,66,0': 'stone', '1,66,0': 'stone' }), origin).throwAim.y, 64 + 1.62);

  const enclosed = {};
  for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++) for (let y = 64; y <= 67; y++) enclosed[`${x},${y},${z}`] = 'stone';
  for (const [x, z] of [[0, 0], [1, 0], [0, 1]]) { enclosed[`${x},64,${z}`] = 'air'; enclosed[`${x},65,${z}`] = 'air'; }
  const alcove = createTerrain(enclosed);
  assert.equal(planDiscardCorridor(alcove, origin).stepAwayPos, null);
  assert.equal(planRoomClear({ ledger: makeFullStorage({ name: 'cobblestone', count: 64 }), terrain: alcove, pos: origin, requireStepAway: true }).reason, 'no_step_away_exit');

  const tunnel = { ...enclosed, '0,64,1': 'stone', '0,65,1': 'stone' };
  for (const [x, z] of [[0, 0], [1, 0], [2, 0], [3, 0]]) { tunnel[`${x},64,${z}`] = 'air'; tunnel[`${x},65,${z}`] = 'air'; }
  const tunnelPlan = planRoomClear({ ledger: makeFullStorage({ name: 'cobblestone', count: 64 }), terrain: createTerrain(tunnel), pos: origin, requireStepAway: true });
  assert.deepEqual([tunnelPlan.ok, tunnelPlan.selfClearingThrow], [true, true]);

  const keepPlan = planRoomClear({
    ledger: makeFullStorage({ name: 'dirt', count: 32 }, { 9: { name: 'cobblestone', count: 64 }, 10: { name: 'diamond_pickaxe', count: 1 } }),
    terrain: openTerrain, pos: origin, keepItems: ['cobblestone'], avoidHeading: { x: 1, z: 0 },
  });
  assert.deepEqual([keepPlan.ok, keepPlan.item, keepPlan.throwDir], [true, 'dirt', { dx: -1, dz: 0 }]);
  assert.equal(planRoomClear({ ledger: makeFullStorage({ name: 'diamond_pickaxe', count: 1 }), terrain: openTerrain, pos: origin }).ok, false);
});

// 4. window-clicks.js
test('window-clicks achieves exact move/drop counts across 1..64, handles occupied targets & maxStack=16, and rejects bad args', () => {
  const sim = (srcStart, dstStart, maxStack, steps, isDrop = false) => {
    let src = srcStart, dst = dstStart, dropped = 0, cur = 0;
    for (const s of steps) {
      if (s.slot === -999 && isDrop) { if (s.button === 0) { dropped += cur; cur = 0; } else { dropped++; cur--; } continue; }
      if (s.mode === 4) { if (s.button === 0) { dropped++; src--; } else { dropped += src; src = 0; } continue; }
      const isSrc = s.target === 'source'; let v = isSrc ? src : dst;
      if (s.button === 0) { if (cur === 0) { cur = v; v = 0; } else if (v === 0) { v = cur; cur = 0; } else { const add = Math.min(cur, maxStack - v); v += add; cur -= add; } }
      else { if (cur === 0 && v > 0) { const take = Math.ceil(v / 2); cur = take; v -= take; } else if (cur > 0 && v < maxStack) { cur--; v++; } }
      if (isSrc) src = v; else dst = v;
    }
    return { src, dst, dropped, cur };
  };
  assert.deepEqual([planMinimalMoveClicks(10, 0, 0), planMinimalDropClicks(10, 0)], [[], []]);
  for (let m = 1; m <= 64; m++) {
    const plan = planMinimalMoveClicks(64, 0, m, 64); assert.ok(plan.length <= 10);
    const out = sim(64, 0, 64, plan); assert.deepEqual([out.cur, out.dst, out.src], [0, m, 64 - m]);
  }
  for (const [src, dst, mv, max] of [[16, 4, 7, 16], [40, 20, 13, 64], [12, 10, 12, 64]]) {
    const out = sim(src, dst, max, planMinimalMoveClicks(src, dst, mv, max)); assert.deepEqual([out.cur, out.dst, out.src], [0, dst + mv, src - mv]);
  }
  for (let d = 1; d <= 64; d++) {
    const plan = planMinimalDropClicks(64, d); assert.ok(plan.length <= 17);
    if ([1, 2, 31, 32, 48, 63, 64].includes(d)) assert.ok(plan.length <= 4);
    const out = sim(64, 0, 64, plan, true); assert.deepEqual([out.cur, out.dropped, out.src], [0, d, 64 - d]);
  }
  for (const bad of [
    () => planMinimalMoveClicks(-1, 0, 1), () => planMinimalMoveClicks(5, -1, 1), () => planMinimalMoveClicks(5, 0, -1),
    () => planMinimalMoveClicks(5, 0, 1, 65), () => planMinimalMoveClicks(5, 0, 6), () => planMinimalMoveClicks(10, 60, 5, 64),
    () => planMinimalDropClicks(-1, 1), () => planMinimalDropClicks(5, -1), () => planMinimalDropClicks(5, 1, 0), () => planMinimalDropClicks(5, 6),
  ]) assert.throws(bad, { code: E.BAD_ARGUMENT });
});

// 5. player-slots.js & window-transport pure helpers
test('player-slots maps slots, tracks revisions & stale heldToolSnapshot, diffs snapshots, and decodes wire stacks', () => {
  assert.deepEqual([handSlot({ quickBarSlot: 2 }), handSlot({ quickBarSlot: null, heldItem: { slot: 40 } }), handSlot({ quickBarSlot: 99 })], [38, 40, null]);
  assert.deepEqual([playerWindowSlot(12, 27, true), playerWindowSlot(5, 27, true), playerWindowSlot(5, 27, false)], [30, null, 5]);
  assert.deepEqual([0, 8, 9, 35, 36, 39, 40, -1, 41, 1.5].map(mapPlayerSetSlot), [36, 44, 9, 35, 8, 5, 45, null, null, null]);
  assert.deepEqual([extractItemDamage({ value: { Damage: { value: 12 } } }), extractItemDamage({ value: { Damage: 7 } }), extractItemDamage({ damage: 3 }), extractItemDamage(null)], [12, 7, 3, null]);
  assert.deepEqual(extractItemEnchants({ value: { StoredEnchantments: { value: { value: [{ id: { value: 'minecraft:mending' }, lvl: { value: 1 } }] } } } }), [{ name: 'mending', lvl: 1 }]);
  assert.equal(safeDroppedItem({ registry: { supportFeature: () => 8 } }, { metadata: { 8: true }, getDroppedItem: () => ({ name: 'coal', count: 2 }) }).name, 'coal');
  assert.equal(safeDroppedItem({ registry: { supportFeature: () => 8 } }, { metadata: {} }), null);

  const diffs = diffSlotSnapshots(
    [{ name: 'iron_pickaxe', count: 1, damage: null, nbt: null }],
    { 0: { name: 'iron_pickaxe', count: 1, damage: 1, nbt: { Damage: 1 } }, 1: { name: 'coal', count: 3 } },
  );
  assert.deepEqual(diffs.map((d) => [d.slot, d.damageDelta, d.countDelta, d.transformed]), [[0, 1, 0, false], [1, null, 3, true]]);
  assert.equal(toUpdateSlotItem({ registry: mcData }, absent), null);
  assert.equal(toUpdateSlotItem({ registry: { items: { 5: { name: 'oak_planks' } } } }, { present: true, itemId: 5, itemCount: 4 }).name, 'oak_planks');
  assert.equal(toUpdateSlotItem({ registry: { items: {} } }, { present: true, itemId: 999, itemCount: 1 }), null);

  const wireSword = stack('diamond_sword', 1, {
    type: 'compound', name: '',
    value: { Damage: { type: 'int', value: 5 }, Enchantments: { type: 'list', value: { type: 'compound', value: [{ id: { type: 'string', value: 'minecraft:sharpness' }, lvl: { type: 'short', value: 3 } }] } } },
  });
  const pcDecoded = decodeSlotStack({ registry: mcData }, wireSword);
  assert.deepEqual([pcDecoded.name, pcDecoded.durabilityUsed, pcDecoded.enchants[0].name], ['diamond_sword', 5, 'sharpness']);
  assert.equal(decodeSlotStack({ registry: { items: { 10: { name: 'coal' } } } }, { present: true, itemId: 10, itemCount: 3 }).count, 3);
  assert.equal(decodeSlotStack({ registry: mcData }, absent), null);
  assert.deepEqual([sameStack(null, undefined), sameStack(pcDecoded, { name: 'diamond_sword', count: 1, nbt: wireSword.nbtData }), sameStack(pcDecoded, { name: 'diamond_sword', count: 2, nbt: wireSword.nbtData })], [true, true, false]);

  const ps = new PlayerSlots();
  const bot = { quickBarSlot: 0, heldItem: { name: 'iron_pickaxe', type: itemId('iron_pickaxe'), count: 1, slot: 36, enchants: [{ name: 'efficiency', lvl: 2 }] }, inventory: { slots: Array(46).fill(null) }, registry: mcData };
  bot.inventory.slots[36] = bot.heldItem;
  assert.equal(ps.heldToolSnapshot(bot).source, 'bot');
  ps.apply(bot, { windowId: 0, slot: 36, item: stack('iron_pickaxe', 1, { Damage: 249 }) }, false);
  ps.apply(bot, { windowId: 0, slot: 1, item: stack('oak_planks', 2) }, false);
  const snapBefore = ps.heldToolSnapshot(bot);
  assert.deepEqual([snapBefore.present, snapBefore.name, snapBefore.damage, snapBefore.slot], [true, 'iron_pickaxe', 249, 36]);
  assert.ok(snapBefore.slotRev >= 1 && ps.revision >= 1 && ps.hydrated && ps.snapshotSlots({ includeCrafting: true, includeArmor: true }).has(1));
  assert.equal(ps.totals().iron_pickaxe, 1);

  ps.apply(bot, { windowId: 0, slot: 36, item: absent }, false);
  const snapAfter = ps.heldToolSnapshot(bot);
  assert.deepEqual([snapAfter.present, snapAfter.name, snapAfter.staleBotMismatch, isCompatibleHeldTool(snapBefore, snapAfter), isCompatibleHeldTool(snapAfter, snapAfter), isCompatibleHeldTool(null, snapAfter)], [false, null, true, false, true, false]);
  assert.ok(snapAfter.slotRev > snapBefore.slotRev);
  ps.open(7); assert.deepEqual([ps.setWindowProperty(7, 0, 120), ps.setWindowProperty(8, 0, 120)], [true, false]);
  ps.close({ id: 0 }); ps.reset();
  assert.deepEqual([ps.hydrated, ps.slotRevision('bad')], [false, ps.revision]);
});

// 6. container-memory.js + V7-F4 guards
test('ContainerMemory LRU/double-chest/invalidation/query and V7-F4 container flip + architecture guards', () => {
  const mem = new ContainerMemory({ maxEntries: 64 });
  assert.deepEqual([mem.recordSnapshot({ pos: null }), mem.get({ pos: null }), mem.invalidatePos({ pos: null })], [null, null, false]);
  mem.recordSnapshot({ epoch: 1, dimension: 'overworld', pos: { x: 11, y: 64, z: 10 }, partnerPos: { x: 10, y: 64, z: 10 }, title: 'Large Chest', containerType: 'chest', slots: [{ slot: 0, name: 'iron_ingot', count: 16 }] });
  assert.deepEqual(mem.get({ epoch: 1, dimension: 'overworld', pos: { x: 11, y: 64, z: 10 } })?.canonicalPos, { x: 10, y: 64, z: 10 });
  assert.equal(mem.get({ epoch: 2, dimension: 'overworld', pos: { x: 10, y: 64, z: 10 } }), null);

  mem.recordSnapshot({ epoch: 1, dimension: 'overworld', pos: { x: 15, y: 64, z: 0 }, partnerPos: { x: 16, y: 64, z: 0 }, title: 'Split', slots: [] });
  assert.deepEqual([mem.markStaleByChunk(1, 0, 1, 'overworld'), mem.markStaleByChunk(1, 0, 1, 'overworld')], [1, 0]);
  assert.equal(mem.get({ epoch: 1, dimension: 'overworld', pos: { x: 15, y: 64, z: 0 } })?.stale, true);
  assert.equal(mem.query({ radius: 32, origin: { x: 10, y: 64, z: 10 }, epoch: 1, dimension: 'overworld', includeStale: false }).length, 1);
  const allNear = mem.query(32, { x: 10, y: 64, z: 10 }, { epoch: 1, dimension: 'overworld', includeStale: true });
  assert.deepEqual([allNear.length, allNear[0].title], [2, 'Large Chest']);
  assert.equal(mem.invalidatePos({ epoch: 1, dimension: 'overworld', pos: { x: 16, y: 64, z: 0 } }), true);
  mem.recordSnapshot({ epoch: 2, dimension: 'overworld', pos: { x: 1, y: 64, z: 1 }, slots: [] });
  mem.clearEpoch(2); assert.equal(mem.size, 1);
  mem.clearEpoch(); assert.equal(mem.size, 0);
  for (let i = 0; i < 70; i++) mem.recordSnapshot({ epoch: 1, dimension: 'overworld', pos: { x: i * 3, y: 64, z: 0 }, title: 'Chest', slots: [] });
  assert.equal(mem.size, 64);

  for (const [b, p, a, v] of [['barrel', 'open', false, true], ['furnace', 'lit', false, true], ['smoker', 'lit', true, false], ['blast_furnace', 'lit', false, true]])
    assert.equal(shouldInvalidateContainerMemory({ prevName: b, prevProps: { [p]: a }, nextName: b, nextProps: { [p]: v }, knownType: b }), false);
  for (const args of [
    { prevName: 'chest', prevProps: { type: 'single' }, nextName: 'chest', nextProps: { type: 'left' }, knownType: 'chest', partnerPos: null },
    { prevName: 'chest', prevProps: { type: 'left' }, nextName: 'chest', nextProps: { type: 'single' }, knownType: 'chest', partnerPos: { x: 1, y: 64, z: 0 } },
    { prevName: 'barrel', prevProps: { open: false }, nextName: 'air', nextProps: {}, knownType: 'barrel' },
  ]) assert.equal(shouldInvalidateContainerMemory(args), true);
  for (const rel of ['src/body/protocol/dig-763.ts', 'src/body/placement-verifier.ts', 'src/body/navigation/executor.ts'])
    assert.equal(/(?:const|let|var)\s+BROKEN_REPLACEMENT_BLOCKS\s*=/.test(fs.readFileSync(path.resolve(rel), 'utf8')), false);
  const offenders = [], walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith('.ts')) fs.readFileSync(full, 'utf8').split(/\r?\n/).forEach((l, i) => {
        const t = l.trim();
        if (!t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*') && /\{\s*\.\.\.\s*op(?:\b|,|\s|\})/.test(t)) offenders.push(`${full}:${i + 1}`);
      });
    }
  };
  walk(path.resolve('src/body'));
  assert.deepEqual(offenders, []);
});

// 7. pickup.js
test('PickupController separates reached/collected/obtained, handles merge, ID reuse, nudge, dedup, multi-leg & filters', async () => {
  const terrain = createTerrain({}, 63);
  assert.deepEqual([
    projectDropTarget(null, terrain),
    projectDropTarget({ isValid: true, onGround: false, position: { x: 1.5, y: 66.2, z: 0.5 }, velocity: { y: -0.2 } }, terrain),
    projectDropTarget({ isValid: true, onGround: true, position: { x: 1.5, y: 64, z: 0.5 }, velocity: { y: 0 } }, terrain),
  ], [null, { x: 1.5, y: 64, z: 0.5 }, { x: 1.5, y: 64, z: 0.5 }]);
  assert.notEqual(dropApproachKey(terrain, { x: 0, y: 64, z: 0 }, { x: 2, y: 64, z: 0 }), dropApproachKey(createTerrain({ '1,64,0': 'stone' }, 63), { x: 0, y: 64, z: 0 }, { x: 2, y: 64, z: 0 }));
  const makeRig = () => {
    const ledger = new PlayerSlots(), emitter = new EventEmitter(), session = { trackedDrops: new Map(), excludedDropIds: new Set() };
    const bot = Object.assign(new EventEmitter(), {
      _client: new EventEmitter(), entity: { id: 1, position: { x: 0.5, y: 64, z: 0.5 }, width: 0.6, height: 1.8 },
      entities: {}, game: { dimension: 'overworld' }, registry: { items: { 1: { name: 'stone' }, 4: { name: 'cobblestone' }, 5: { name: 'oak_log' } }, supportFeature: () => 8 },
    });
    let epoch = 1, navCalls = [], navImpl = async () => ({ reached: true, pos: { ...bot.entity.position }, edits: { broken: 0, placed: 0 } });
    const ctrl = createPickupController({
      getBot: () => bot, getSession: () => session, getLedger: () => ledger, getData: () => mcData, getTerrain: () => terrain,
      getEpoch: () => epoch, getDimension: () => bot.game.dimension, eventEmitter: emitter,
      runNavigation: async (goal, spec, op) => { navCalls.push({ goal, spec, op }); return navImpl(goal, spec, op); }, pickupDelayMs: 20, nudgeAfterMs: 30,
    });
    const setSlot = (s, name, count) => { ledger.apply(bot, { windowId: 0, slot: s, item: name ? { present: true, itemId: name === 'stone' ? 1 : name === 'cobblestone' ? 4 : 5, itemCount: count } : absent }, false); emitter.emit('serverInventory', { epoch, seq: ledger.seq, dimension: bot.game.dimension }); };
    return { bot, ledger, session, ctrl, navCalls, setNav: (fn) => { navImpl = fn; }, setSlot };
  };
  { const { ctrl } = makeRig(), t0 = performance.now(), res = await ctrl.pickup({ entityId: 999 }, ctx()); assert.deepEqual([res.status, res.reason, res.reached, res.collected, res.obtained], ['blocked', 'target_missing', false, false, 0]); assert.ok(performance.now() - t0 < 80); }
  { const { bot, ctrl } = makeRig();
    bot.entities[50] = { id: 50, uuid: 'u50', name: 'item', metadata: { 8: 1 }, position: { x: 0.7, y: 64, z: 0.5 }, getDroppedItem: () => ({ name: 'oak_log', count: 1 }) };
    const r1 = await ctrl.pickup({ entityId: 50, maxInBoxWaitMs: 35 }, ctx());
    bot.entities[51] = { id: 51, uuid: 'u51', name: 'item', metadata: { 8: 1 }, position: { x: 0.7, y: 64, z: 0.5 }, getDroppedItem: () => ({ name: 'oak_log', count: 1 }) };
    setTimeout(() => { bot._client.emit('collect', { collectedEntityId: 51, collectorEntityId: 1, pickupItemCount: 1 }); delete bot.entities[51]; }, 5);
    const r2 = await ctrl.pickup({ entityId: 51, collectInventoryGraceMs: 25 }, ctx());
    assert.deepEqual([r1.status, r1.reached, r1.collected, r1.obtained, r2.status, r2.reached, r2.collected, r2.obtained], ['blocked', true, false, 0, 'unconfirmed', true, true, 0]);
  }
  { const { bot, ctrl, setNav, setSlot } = makeRig(); setSlot(36, 'oak_log', 1);
    bot.entities[60] = { id: 60, uuid: 'u60', name: 'item', metadata: { 8: 1 }, position: { x: 2.0, y: 64, z: 0.5 }, getDroppedItem: () => ({ name: 'oak_log', count: 2 }) };
    setNav(async () => { bot.entity.position = { x: 2.0, y: 64, z: 0.5 }; return { reached: true, pos: { ...bot.entity.position }, edits: { broken: 0, placed: 0 } }; });
    setTimeout(() => { delete bot.entities[60]; setSlot(36, 'oak_log', 3); }, 10);
    const res = await ctrl.pickup({ entityId: 60, collectInventoryGraceMs: 40 }, ctx());
    assert.deepEqual([res.status, res.obtained, res.collected], ['ok', 2, false]);
  }
  { const { bot, ctrl } = makeRig();
    bot.entities[70] = { id: 70, uuid: 'u70-old', name: 'item', metadata: { 8: 1 }, position: { x: 0.8, y: 64, z: 0.5 }, getDroppedItem: () => ({ name: 'cobblestone', count: 1 }) };
    setTimeout(() => {
      bot._client.emit('collect', { collectedEntityId: 70, collectorEntityId: 99, pickupItemCount: 1 });
      bot._client.emit('entity_destroy', { entityIds: [70] }); delete bot.entities[70];
      bot.entities[70] = { id: 70, uuid: 'u70-new', name: 'item', metadata: { 8: 1 }, position: { x: 0.8, y: 64, z: 0.5 }, getDroppedItem: () => ({ name: 'cobblestone', count: 1 }) };
      bot.emit('entitySpawn', bot.entities[70]); bot._client.emit('collect', { collectedEntityId: 70, collectorEntityId: 1, pickupItemCount: 1 });
    }, 10);
    const res = await ctrl.pickup({ entityId: 70 }, ctx());
    assert.deepEqual([res.status, res.reason, res.collectedByOther, res.collected, res.obtained], ['blocked', 'collected_by_other', true, false, 0]);
  }
  { const { bot, session, ctrl, navCalls, setNav, setSlot } = makeRig();
    bot.entities[80] = { id: 80, uuid: 'u80', name: 'item', metadata: {}, position: { x: 1.6, y: 64, z: 0.5 } };
    session.trackedDrops.set(80, { item: 'cobblestone', count: 3 });
    setNav(async (goal) => {
      if (goal.kind === 'point' && goal.radius === 0.3) { bot.entity.position = { x: 1.5, y: 64, z: 0.5 }; bot._client.emit('collect', { collectedEntityId: 80, collectorEntityId: 1, pickupItemCount: 3 }); delete bot.entities[80]; setSlot(36, 'cobblestone', 3); }
      return { reached: true, pos: { ...bot.entity.position }, edits: { broken: 0, placed: 0 } };
    });
    const res = await ctrl.pickup({ origin: { x: 1, y: 64, z: 0 }, radius: 4.5, items: (info) => info?.name === 'cobblestone', timeoutMs: 300 }, ctx());
    assert.deepEqual([res.status, res.obtained, res.remaining.length, navCalls.some((c) => c.goal.kind === 'point' && c.goal.radius === 0.3)], ['ok', 3, 0, true]);
    assert.deepEqual([(await ctrl.pickup({ origin: { x: 1, y: 64, z: 0 }, radius: 4, items: 'oak_log' }, ctx())).obtained, (await ctrl.pickup({ origin: { x: 1, y: 64, z: 0 }, radius: 4, items: ['oak_log'] }, ctx())).obtained], [0, 0]);
  }
  { const { bot, ledger, ctrl, setSlot } = makeRig(); setSlot(36, 'cobblestone', 2);
    bot.entities[85] = { id: 85, uuid: 'u85', name: 'item', metadata: { 8: 1 }, position: { x: 1.5, y: 64, z: 0.5 }, getDroppedItem: () => ({ name: 'cobblestone', count: 1 }) };
    setTimeout(() => { setSlot(36, null, 0); setSlot(9, 'cobblestone', 2); setSlot(36, 'cobblestone', 1); bot._client.emit('collect', { collectedEntityId: 85, collectorEntityId: 1, pickupItemCount: 1 }); delete bot.entities[85]; }, 10);
    const r = await ctrl.pickup({ entityId: 85 }, ctx());
    assert.deepEqual([r.status, r.collected, r.obtained, ledger.count('cobblestone')], ['ok', true, 1, 3]);
    const r2 = makeRig(); let leg = 0;
    r2.bot.entities[90] = { id: 90, uuid: 'u90', name: 'item', metadata: { 8: 1 }, position: { x: 8.5, y: 64, z: 0.5 }, getDroppedItem: () => ({ name: 'cobblestone', count: 1 }) };
    r2.setNav(async () => {
      leg++;
      if (leg === 1) { r2.bot.entity.position = { x: 4.5, y: 64, z: 0.5 }; return { reached: false, reason: 'search_budget', pos: { ...r2.bot.entity.position }, edits: { broken: 0, placed: 0 } }; }
      r2.bot.entity.position = { x: 8.5, y: 64, z: 0.5 }; r2.bot._client.emit('collect', { collectedEntityId: 90, collectorEntityId: 1, pickupItemCount: 1 }); delete r2.bot.entities[90]; r2.setSlot(36, 'cobblestone', 1);
      return { reached: true, pos: { ...r2.bot.entity.position }, edits: { broken: 0, placed: 0 } };
    });
    const mRes = await r2.ctrl.pickup({ entityId: 90, timeoutMs: 6000 }, ctx());
    assert.deepEqual([mRes.status, mRes.obtained, leg, r2.navCalls[0].op.timeoutMs > 1200], ['ok', 1, 2, true]);
  }
});

// 8. Driver lifecycle, spawn, chat, protocol 763 block/state codec, telemetry & MineflayerAdapter wiring
test('MineflayerDriver handles LAN cancel, spawn resync/fencing, chat UUID filter, 763 block codec & Adapter wiring', async (t) => {
  await assert.rejects(createMineflayerDriver({ ...profile, version: '1.19.4' }, { resolveEndpoint: async () => endpoint, createBotImpl: makeBot, loadPathfinder() {} }).connect(1), { code: E.VERSION_MISMATCH });
  { // Lazy cancellable LAN resolution
    let sig, created = 0; const found = Promise.withResolvers();
    const { d } = makeDriver(t, { resolveEndpoint: (_p, o) => { sig = o.signal; return found.promise; }, createBotImpl: () => { created++; return makeBot(); } });
    assert.equal(sig, undefined);
    const login = d.connect(1), canceled = assert.rejects(login, { code: E.INTERRUPTED });
    await d.disconnect(); assert.equal(sig.aborted, true); found.resolve(endpoint); await canceled; assert.equal(created, 0);
  }
  { // Spawn replayable gate, entity/feet/inventory check, old-bot packet fencing, EPOCH_STALE
    let curBot, opts;
    const { d } = makeDriver(t, { createBotImpl: (o) => { opts = o; return (curBot = makeBot()); } });
    await d.connect(1); const oldBot = curBot;
    assert.deepEqual(opts, { ...endpoint, auth: 'offline', version: '1.20.1', username: 'GeminiOVO', hideErrors: true });
    await assert.rejects(d.connect(1), { code: E.BODY_BUSY });
    oldBot.setBlock({ x: 0, y: 64, z: 0 }, null); oldBot.emit('spawn');
    const w = d.waitForSpawn(1); assert.equal(w, d.waitForSpawn(1));
    let done = false; w.then(() => { done = true; });
    const saved = oldBot.entity; oldBot.entity = null; emitContents(oldBot); await turn(); assert.equal(done, false);
    oldBot.entity = saved; emitContents(oldBot); await turn(); assert.equal(done, false);
    oldBot.cells.delete('0,64,0'); await w; assert.deepEqual([done, d.readinessState()], [true, 'ready/available']);

    await d.disconnect(); await d.connect(2);
    const evs = []; d.on('chat', (e) => evs.push(e)); d.on('lifecycle', (e) => evs.push(e));
    oldBot.emit('chat', 'Alice', 'old'); emitSlot(oldBot, 36, stack('oak_planks', 5)); oldBot.emit('end');
    assert.deepEqual([evs.length, d.authoritativeCount('oak_planks')], [0, 0]);
    curBot.emit('spawn'); emitContents(curBot); await d.waitForSpawn(2);
    await assert.rejects(d.waitForSpawn(1), { code: E.EPOCH_STALE });
  }
  { // Delayed inventory resync before ready; terminal spawn rejections
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'] });
    const { bot, d } = makeDriver(t), sync = Promise.withResolvers();
    let reqs = 0, ready = false;
    bot._syncWindow = () => { reqs++; return sync.promise; };
    await d.connect(1); bot.emit('spawn');
    const wait = d.waitForSpawn(1).then(() => { ready = true; });
    t.mock.timers.tick(600); await Promise.resolve(); assert.deepEqual([reqs, ready], [1, false]);
    emitContents(bot, { 36: stack('oak_planks', 5) }); sync.resolve(); await wait;
    assert.equal(d.authoritativeCount('oak_planks'), 5);
    for (const type of ['end', 'kicked', 'error', 'timeout', 'cancel']) {
      const f = makeDriver(t); await f.d.connect(1);
      const p = assert.rejects(f.d.waitForSpawn(1), { code: type === 'timeout' ? E.TIMEOUT : type === 'cancel' ? E.INTERRUPTED : E.NOT_CONNECTED });
      if (type === 'timeout') t.mock.timers.tick(15000); else if (type === 'cancel') await f.d.disconnect(); else f.bot.emit(type, new Error(type));
      await p;
    }
    t.mock.timers.reset();
  }
  { // Chat UUID filter, health throttle, 763 block/state codec, telemetry & Adapter delegators
    const { bot, d, body } = await readyAdapter(t);
    const chat = [], noise = [], changes = [], blocks = [];
    body.on('chat', (e) => chat.push(e)); body.on('environment', (e) => noise.push(e.type));
    body.on('lifecycle', (e) => { changes.push(e.type); body.setEpoch(e.epoch + 1); }); body.on('serverBlock', (e) => blocks.push(e));

    bot.emit('message', { text: '<Alice> forged' }, 'system', null); bot.emit('chat', 'Alice', 'forged', null, { text: '<Alice> forged' });
    bot.emit('chat', bot.username, 'echo'); bot.emit('chat', 'Alice', 'hi'); bot.emit('chat', 'Bob', 'hello');
    assert.deepEqual(chat, [{ epoch: 1, name: 'Alice', uuid: 'a-uuid', text: 'hi' }, { epoch: 1, name: 'Bob', uuid: null, text: 'hello' }]);
    bot.health = 12; bot.food = 14; bot.emit('health'); bot.emit('health'); assert.deepEqual(noise, ['low_food', 'low_health']);

    const p = { x: -1, y: -30, z: 11 };
    bot.emit('blockUpdate', p, 'oak_planks'); assert.equal(blocks.length, 0);
    for (const name of ['grass', 'cave_air', 'void_air', 'water', 'lava']) bot._client.emit('block_change', { location: p, type: stateIdFor(name) });
    assert.deepEqual(blocks.map((b) => b.state), ['grass', 'air', 'air', 'water', 'lava']);
    const rec = (name, x, y, z) => (BigInt(stateIdFor(name)) << 12n) | (BigInt(x) << 8n) | (BigInt(z) << 4n) | BigInt(y);
    bot._client.emit('multi_block_change', { chunkCoordinates: { x: -2, y: -4, z: -6 }, records: [Number(rec('oak_planks', 15, 1, 3)), rec('grass', 2, 11, 8)] });
    assert.deepEqual(blocks.slice(-2).map((b) => [b.pos, b.state]), [[{ x: -17, y: -63, z: -93 }, 'oak_planks'], [{ x: -30, y: -53, z: -88 }, 'grass']]);
    for (const [sid, name, props] of [[6005, 'oak_trapdoor', { facing: 'west', half: 'bottom', open: true, powered: false, waterlogged: false }], [5779, 'snow', { layers: 8 }], [132, 'oak_log', { axis: 'z' }]]) {
      bot._client.emit('block_change', { location: { x: 3, y: 65, z: -1 }, type: sid });
      assert.deepEqual([blocks.at(-1).state, blocks.at(-1).properties], [name, props]);
    }
    bot.setBlock(p, 'grass'); assert.deepEqual([body.isPassable(p), body.blocksSight(p), body.blockAt(p)], [true, false, 'grass']);
    bot.setBlock(p, 'stone'); assert.deepEqual([body.isPassable(p), body.blocksSight(p)], [false, true]);
    bot.setBlock(p, null); assert.deepEqual([body.isPassable(p), body.blocksSight(p), body.blockAt(p)], [false, true, null]);

    // Adapter delegation & driver helpers
    body.setStopGeneration(1); body.setAutonomyPolicy({ autoDefend: true, fallWaterReflex: false });
    assert.deepEqual([body.telemetry().connected, body.dimension(), body.usesNavigationEngine, body.bedWorks(), d.isUltrawarm(), body.readinessState()], [true, 'overworld', true, true, false, 'ready/available']);
    assert.deepEqual([body.slotSnapshot().slots.length, body.knownContainers(16).length, body.isFullBlock('stone'), body.hasActiveHazard('lava'), body.worldQuery() != null], [46, 0, true, false, true]);
    assert.equal(body.inspectWindow().id, 0);
    assert.ok(body.workPose() && body.toolSnapshot({}) && body.threatSample() && body.observedBlock({ x: 0, y: 63, z: 0 }));
    assert.deepEqual([body.droppedItems(8), body.findRecipes({ item: 'stick' })].map((v) => Array.isArray(v)), [true, true]);
    body.express('wave', {}); body.chat('hello');
    assert.deepEqual([(await body.wait({ durationMs: 5 }, ctx())).status, (await body.look({ yaw: 0, pitch: 0 }, ctx())).status, (await body.control({ action: 'jump', durationMs: 5 }, ctx())).status], ['ok', 'ok', 'ok']);
    assert.ok((await body.observeBlocks({ positions: [{ x: 0, y: 63, z: 0 }] }, ctx())) && (await body.observeBox({ min: { x: 0, y: 63, z: 0 }, max: { x: 0, y: 64, z: 0 } }, ctx())));
    d.session.navigationMemory.pendingDoors.set('2,64,0', 'oak_door');
    d.session.navigationMemory.epoch = 1; d.session.navigationMemory.dimension = 'overworld';
    assert.equal(body.worldSnapshot({ epoch: 1, dimension: 'overworld' }).readCell({ x: 2, y: 64, z: 0 }).state, 'uncertain');
    const geo = d._createGeometrySetFacade();
    geo.add('4,64,4'); assert.deepEqual([geo.has('4,64,4'), [...geo]], [true, ['4,64,4']]);
    geo.purgeColumn(0, 0); assert.equal(geo.has('4,64,4'), false);
    geo.add('5,64,5'); geo.clear(); assert.equal(geo.has('5,64,5'), false);
    bot.game.dimension = 'the_nether'; assert.deepEqual([d.bedWorks(), d.isUltrawarm()], [false, true]);
    bot.emit('respawn'); let again = false; const gate = body.waitForSpawn(2).then(() => { again = true; });
    emitContents(bot); await turn(); assert.equal(again, false);
    bot.emit('spawn'); await gate; assert.deepEqual(changes, ['dimension']);
    await body.disconnect(); await body.disconnect();
    await assert.rejects(new MineflayerAdapter().connect('local', 1), { code: E.NOT_CONNECTED });
  }
});

// 9. Ledger, container generations, windowId=-2, equipment receipts, mode=2 swap, packet gate, syncWindowOnce & stopControls
test('driver enforces ledger boundaries, container generations, equipment receipts, packet gate, syncWindowOnce & stopControls', async (t) => {
  { // Ledger 9..45, open/closed mapping, reused container ID generations, windowId=-2
    const { bot, d } = await readyDriver(t), seq = [];
    d.on('serverInventory', (p) => seq.push(p.seq));
    emitContents(bot, { 0: stack('oak_planks', 64), 5: stack('oak_planks', 64), 9: stack('oak_planks', 1), 35: stack('oak_planks', 2), 36: stack('oak_planks', 3), 44: stack('oak_planks', 4), 45: stack('oak_planks', 5) }, 0, 46, stack('oak_planks', 64));
    assert.deepEqual([d.session.playerCursor?.name, d.authoritativeCount('oak_planks')], ['oak_planks', 15]);
    for (const i of [-1, 0, 4, 5, 8, 46]) emitSlot(bot, i, stack('oak_planks', 64));
    emitSlot(bot, 36, stack('oak_planks', 64), -1); emitSlot(bot, 36, stack('oak_planks', 64), 8); assert.equal(seq.length, 1);

    const wA = { id: 3, inventoryStart: 10, inventoryEnd: 46, slots: Array(46) };
    bot.currentWindow = wA; bot.emit('windowOpen', wA);
    emitSlot(bot, 0, stack('oak_planks', 64), 3); emitSlot(bot, 10, stack('oak_planks', 7), 3); assert.equal(d.authoritativeCount('oak_planks'), 21);
    emitContents(bot, { 10: stack('oak_planks', 4), 37: stack('oak_planks', 2), 45: stack('oak_planks', 3) }, 3); assert.equal(d.authoritativeCount('oak_planks'), 14);
    bot.currentWindow = null; bot.emit('windowClose', wA); assert.equal(d.ledger.inventoryStateStale, true);
    emitSlot(bot, 37, stack('oak_planks', 1), 3); assert.equal(d.authoritativeCount('oak_planks'), 13);

    const wB = { id: 4, inventoryStart: 3, inventoryEnd: 39, slots: Array(39) }, wC = { id: 3, inventoryStart: 27, inventoryEnd: 63, slots: Array(63) };
    bot._client.emit('open_horse_window', { windowId: 4 }); bot.currentWindow = wB; bot.emit('windowOpen', wB);
    emitSlot(bot, 10, stack('coal', 9), 3); assert.equal(d.authoritativeCount('coal'), 0);
    bot._client.emit('open_window', { windowId: 3 }); const genC = d.ledger.windowGeneration;
    bot.currentWindow = wC; bot.emit('windowOpen', wC); bot.emit('windowClose', wA);
    emitSlot(bot, 28, stack('coal', 10), 3); emitContents(bot, { 10: stack('coal', 11) }, 3, 46);
    assert.deepEqual([d.authoritativeCount('coal'), d.ledger.windowGeneration], [0, genC]);
    emitContents(bot, { 27: stack('coal', 3) }, 3, 63); emitSlot(bot, 28, stack('coal', 4), 3); assert.equal(d.authoritativeCount('coal'), 7);

    bot.currentWindow = null; bot.emit('windowClose', wC); emitContents(bot);
    const updates = []; bot.inventory.updateSlot = (s, it) => updates.push([s, it?.name ?? null]);
    for (const [s, n, c] of [[0, 'stick', 2], [9, 'coal', 3], [36, 'iron_boots', 1], [39, 'iron_helmet', 1], [40, 'shield', 1], [-1, 'oak_planks', 1]]) emitSlot(bot, s, stack(n, c), -2);
    assert.deepEqual(updates, [[36, 'stick'], [9, 'coal'], [8, 'iron_boots'], [5, 'iron_helmet'], [45, 'shield']]);
    assert.deepEqual([Object.hasOwn(bot.inventory.slots, '-1'), d.authoritativeCount('shield', 44), d.authoritativeCount('shield', 45)], [false, 0, 1]);
  }
  { // Equipment receipts, predicted armor ignored, swap both halves, hotbar preference, atomic mode=2 & window_busy
    const { bot, d, body } = await readyAdapter(t);
    bot.inventory.slots[5] = { name: 'iron_helmet', count: 1, slot: 5, type: itemId('iron_helmet') };
    assert.equal(d.snapshot().equipment.head, null);
    const eqEv = [], seq0 = d.authoritativeInventorySeq();
    body.on('serverEquipment', (p) => eqEv.push([p.epoch, p.seq]));
    for (const [s, n] of [[5, 'iron_helmet'], [6, 'iron_chestplate'], [7, 'iron_leggings'], [8, 'iron_boots']]) emitSlot(bot, s, stack(n, 1));
    assert.deepEqual([eqEv.length, d.authoritativeInventorySeq()], [4, seq0]);
    emitSlot(bot, 45, stack('shield', 1)); emitSlot(bot, 38, stack('stick', 1)); bot.quickBarSlot = 2;
    assert.deepEqual(d.snapshot().equipment, { hand: 'stick', offhand: 'shield', head: 'iron_helmet', torso: 'iron_chestplate', legs: 'iron_leggings', feet: 'iron_boots' });

    emitContents(bot, { 9: stack('iron_helmet', 1), 5: stack('stone', 1) });
    bot.inventory.slots[9] = { name: 'iron_helmet', count: 1, slot: 9, type: itemId('iron_helmet') };
    bot._syncWindow = async () => {}; bot.equip = () => emitSlot(bot, 5, stack('iron_helmet', 1));
    assert.equal((await d.equipItem({ item: 'iron_helmet', destination: 'head' }, ctx())).effects, FX.UNKNOWN);
    bot._syncWindow = async () => emitSlot(bot, 9, stack('stone', 1));
    assert.equal((await d.equipItem({ item: 'iron_helmet', destination: 'head' }, ctx())).effects, FX.CONFIRMED);

    emitContents(bot, { 9: stack('stone_sword', 1), 40: stack('stone_sword', 1) });
    bot.inventory.slots[9] = { name: 'stone_sword', count: 1, slot: 9, type: itemId('stone_sword') };
    bot.inventory.slots[40] = { name: 'stone_sword', count: 1, slot: 40, type: itemId('stone_sword') };
    bot.quickBarSlot = 0; let picked = null;
    bot.equip = (found) => { picked = found.slot; bot.quickBarSlot = found.slot - 36; };
    assert.deepEqual([(await d.equipItem({ item: 'stone_sword', destination: 'hand' }, ctx())).effects, picked], [FX.CONFIRMED, 40]);

    const nbtA = { type: 'compound', name: '', value: { display: { type: 'compound', value: { Name: { type: 'string', value: 'A' } } } } };
    const nbtB = { type: 'compound', name: '', value: { display: { type: 'compound', value: { Name: { type: 'string', value: 'B' } } } } };
    emitContents(bot, { 36: stack('diamond_pickaxe', 1, nbtA), 12: stack('diamond_pickaxe', 1, nbtB) });
    bot.inventory.slots[36] = { name: 'diamond_pickaxe', count: 1, slot: 36, type: itemId('diamond_pickaxe'), nbt: nbtA };
    bot.inventory.slots[12] = { name: 'diamond_pickaxe', count: 1, slot: 12, type: itemId('diamond_pickaxe'), nbt: nbtB };
    bot.quickBarSlot = 0; bot.lastDigTime = Date.now(); let sawDig = null, m2 = [];
    bot.clickWindow = async (s, b, m) => {
      m2.push([s, b, m]); sawDig = bot.lastDigTime;
      bot.inventory.slots[36] = { name: 'diamond_pickaxe', count: 1, slot: 36, type: itemId('diamond_pickaxe'), nbt: nbtB };
      bot.inventory.slots[12] = { name: 'diamond_pickaxe', count: 1, slot: 12, type: itemId('diamond_pickaxe'), nbt: nbtA };
      emitSlot(bot, 36, stack('diamond_pickaxe', 1, nbtB)); emitSlot(bot, 12, stack('diamond_pickaxe', 1, nbtA));
    };
    assert.deepEqual([(await d.equipItem({ slot: 12, destination: 'hand' }, ctx())).status, m2, sawDig], ['ok', [[12, 0, 2]], 0]);
    assert.ok(bot.lastDigTime > 0);
    openFakeContainer(bot, { id: 8 });
    assert.deepEqual([(await d.equipItem({ item: 'diamond_pickaxe', slot: 12, destination: 'hand' }, ctx())).reason], ['window_busy']);
  }
  { // Outbound window_click gate, withDynamicWindowClick, syncWindowOnce cleanup, releaseControlKeys & stopControls
    const { bot, d } = await readyDriver(t);
    assert.equal(bot._client.write('window_click', { windowId: 0, slot: 1 }), false);
    const win = openFakeContainer(bot, { id: 5 });
    await d.operation(ctx(), async (op) => {
      assert.equal(bot._client.write('window_click', { windowId: 5, slot: 2 }), false);
      await d.withPinnedWindowClick(d.inventoryWindow(win, op), async (pin) => {
        assert.deepEqual([bot._client.write('window_click', { windowId: 0, slot: 1 }), pin.blocked, bot._client.write('window_click', { windowId: 5, slot: 2 })], [false, true, false]);
      });
      await d.withPinnedWindowClick(d.inventoryWindow(win, op), async () => {
        assert.deepEqual([bot._client.write('window_click', { windowId: 5, slot: 2 }), bot._client.write('close_window', { windowId: 5 })], [true, true]);
      });
      await assert.rejects(d.withDynamicWindowClick({ allowedType: /furnace/ }, op, async () => {}), { code: E.BODY_BUSY });
      bot.currentWindow = null; bot.emit('windowClose', win);
      let boundId = null;
      await d.withDynamicWindowClick({ allowedType: /generic/ }, op, async (pin) => {
        const w2 = openFakeContainer(bot, { id: 12, type: 'minecraft:generic_9x3' });
        boundId = pin.windowId; bot.currentWindow = null; bot.emit('windowClose', w2);
      });
      assert.equal(boundId, 12);
    });

    t.mock.timers.enable({ apis: ['setTimeout'] });
    const baseErr = bot.listenerCount('error'), extI = () => {}, extE = () => {};
    bot._syncWindow = (w) => once(bot, 'setWindowItems:' + w.id);
    const sync = d.syncWindowOnce(bot.inventory, { bot, ...ctx() }, 40);
    bot.on('setWindowItems:0', extI); bot.on('error', extE);
    t.mock.timers.tick(40);
    assert.deepEqual([await sync, bot.rawListeners('setWindowItems:0'), bot.listenerCount('error')], [{ timedOut: true }, [extI], baseErr + 1]);
    bot.off('setWindowItems:0', extI); bot.off('error', extE);
    t.mock.timers.reset();

    let deactivated = 0, switched = null, stoppedDig = 0;
    bot.deactivateItem = () => { deactivated++; bot.usingHeldItem = false; };
    bot.setQuickBarSlot = (s) => { switched = s; bot.quickBarSlot = s; };
    bot.stopDigging = () => { stoppedDig++; bot.targetDigBlock = null; };
    bot.setControlState('forward', true); bot.jumpQueued = true; bot.usingHeldItem = true;
    d.session.shieldRaised = true; d._activeHold = { hand: 0, item: 'shield', isBow: false };
    assert.deepEqual([d.releaseControlKeys(), bot.keys.size, bot.jumpQueued, d.session.shieldRaised, deactivated], [true, 0, false, false, 1]);
    bot.quickBarSlot = 2; bot.heldItem = { name: 'bow', slot: 38 }; bot.usingHeldItem = true;
    d._activeHold = { hand: 0, item: 'bow', isBow: true, quickBarSlot: 2 }; bot.targetDigBlock = { position: pos(1, 64, 0) };
    assert.deepEqual([d.releaseControlKeys({ abortDig: true }), deactivated, switched, stoppedDig], [true, 1, 3, 1]);

    emitContents(bot, {}, 0, 46, stack('oak_planks', 1));
    assert.deepEqual([d.releaseControlKeys(), await d.stopControls()], [false, false]);
    emitContents(bot); assert.equal(await d.stopControls(), true);
    bot.currentWindow = { id: 9, close: () => { throw new Error('close_failed'); } };
    assert.equal(await d.stopControls(), false);
  }
});

// 10. WindowTransport + v5Window + v5Drop
test('v5Window & v5Drop verify furnace ticks, hopper drain, result-slot fence, cursor recovery, swap gate, and minimal drops', async (t) => {
  const { bot, d, body } = await readyAdapter(t);
  const obsContainers = []; body.on('container_observed', (e) => obsContainers.push(e));

  // 1. Player window clean move without carriedItem pre-sync, craft stale fences, empty/unrelated quickMove
  let syncCalls = 0; bot._syncWindow = () => { syncCalls++; return new Promise(() => {}); };
  bot.setSlot(9, 'stone', 4);
  bot._client.emit('window_items', { windowId: 0, items: Array.from({ length: 46 }, (_, i) => (i === 9 ? stack('stone', 4) : absent)) });
  assert.equal(d.session.playerCursor, null);
  bot.clickWindow = async (s, b, m) => {
    bot._client.write('window_click', { windowId: 0, slot: s, mouseButton: b, mode: m, stateId: 0, changedSlots: [], cursorItem: absent });
    if (s === 9 && !bot.inventory.selectedItem) { bot.inventory.selectedItem = { name: 'stone', count: 4 }; bot.setSlot(9, null); emitSlot(bot, -1, stack('stone', 4), -1); }
    else if (s === 10 && bot.inventory.selectedItem) { bot.inventory.selectedItem = null; bot.setSlot(10, 'stone', 4); emitSlot(bot, -1, absent, -1); }
  };
  assert.deepEqual([(await d.v5Window({ action: 'move', from: 9, to: 10, count: 4 }, ctx())).status, syncCalls], ['ok', 0]);
  assert.equal((await d.v5Window({ action: 'craft', item: 'oak_planks', count: 1, windowId: 9 }, ctx())).reason, 'window_stale');
  assert.equal((await d.v5Window({ action: 'quickMove', slot: 11 }, ctx())).reason, 'empty_slot');
  bot.clickWindow = async (s, b, m) => { bot._client.write('window_click', { windowId: 0, slot: s, mouseButton: b, mode: m, stateId: 0, changedSlots: [], cursorItem: absent }); setImmediate(() => bot.setSlot(11, 'dirt', 2)); };
  const badQm = await d.v5Window({ action: 'quickMove', slot: 10 }, ctx(1, { timeoutMs: 60 }));
  assert.deepEqual([badQm.status, badQm.effects, badQm.reason], ['unconfirmed', FX.UNKNOWN, 'cursor_unknown']);

  // 2. Furnace: container_observed, result-slot partial fence vs full take, active fuel tick, cursor recovery, fast close
  d.session.lastOpenedContainer = { epoch: 1, dimension: 'overworld', pos: { x: 2, y: 64, z: 0 }, block: 'furnace', windowId: 9, generation: d.ledger.windowGeneration + 1 };
  const fWin = openFakeContainer(bot, {
    id: 9, type: 'minecraft:furnace', title: 'Furnace', invStart: 3, total: 39,
    items: { 2: { name: 'iron_ingot', count: 5 }, 30: { name: 'coal', count: 4 }, 31: { name: 'raw_iron', count: 2 } },
    extra: { craftingResultSlot: 2 },
  });
  assert.equal(obsContainers.length, 1);
  assert.equal((await d.v5Window({ action: 'craft', item: 'oak_planks', count: 1, windowId: 9 }, ctx())).reason, 'window_busy');
  const clicks = [];
  bot.clickWindow = async (s, b, m) => {
    clicks.push([s, b, m]);
    bot._client.write('window_click', { windowId: 9, slot: s, mouseButton: b, mode: m, stateId: 0, changedSlots: [], cursorItem: absent });
    if (s === 2 && !fWin.selectedItem) { fWin.selectedItem = { name: 'iron_ingot', count: 5 }; fWin.slots[2] = null; emitSlot(bot, -1, stack('iron_ingot', 5), -1); emitSlot(bot, 2, absent, 9); }
    else if (s === 3 && fWin.selectedItem) { fWin.selectedItem = null; fWin.slots[3] = { name: 'iron_ingot', count: 5 }; emitSlot(bot, -1, absent, -1); emitSlot(bot, 3, stack('iron_ingot', 5), 9); }
    else if (s === 30 && !fWin.selectedItem) { fWin.selectedItem = { name: 'coal', count: 4 }; fWin.slots[30] = null; emitSlot(bot, -1, stack('coal', 4), -1); emitSlot(bot, 30, absent, 9); }
    else if (s === 1 && fWin.selectedItem) { fWin.selectedItem = null; fWin.slots[1] = { name: 'coal', count: 3 }; emitSlot(bot, -1, absent, -1); emitSlot(bot, 1, stack('coal', 3), 9); bot._client.emit('craft_progress_bar', { windowId: 9, property: 0, value: 1600 }); }
    else if (s === 31 && !fWin.selectedItem) { fWin.selectedItem = { name: 'raw_iron', count: 2 }; fWin.slots[31] = null; emitSlot(bot, -1, stack('raw_iron', 2), -1); emitSlot(bot, 31, absent, 9); }
    else if (s === 31 && fWin.selectedItem) { fWin.selectedItem = null; fWin.slots[31] = { name: 'raw_iron', count: 2 }; emitSlot(bot, -1, absent, -1); emitSlot(bot, 31, stack('raw_iron', 2), 9); }
  };
  const partialTake = await body.execute('mc.window', { action: 'move', from: 2, to: 3, count: 2 }, ctx());
  assert.deepEqual([partialTake.status, partialTake.reason, clicks.length], ['blocked', 'result_slot_atomic_take_only', 0]);
  assert.deepEqual([(await body.execute('mc.window', { action: 'move', from: 2, to: 3, count: 5 }, ctx())).count, (await d.v5Window({ action: 'move', windowId: 9, from: 30, to: 1, count: 4 }, ctx())).status], [5, 'ok']);
  const recMove = await d.v5Window({ action: 'move', windowId: 9, from: 31, to: 0, count: 2, timeoutMs: 200 }, ctx());
  assert.deepEqual([recMove.status, recMove.reason, recMove.cursor], ['blocked', 'window_move_failed', null]);
  bot._syncWindow = async () => { syncCalls++; emitContents(bot); };
  assert.deepEqual([(await d.v5Window({ action: 'close', windowId: 9 }, ctx())).closed], [true]);

  // 3. Hopper drain + empty-cursor move timeout + softYieldSignal pre-send yield + mid-click window swap gate
  const hWin = openFakeContainer(bot, { id: 10, type: 'minecraft:hopper', title: 'Hopper', invStart: 5, total: 41, items: { 14: { name: 'cobblestone', count: 4 }, 15: { name: 'cobblestone', count: 2 } } });
  bot.clickWindow = async (s) => {
    if (s === 14 && !hWin.selectedItem) { hWin.selectedItem = { name: 'cobblestone', count: 4 }; hWin.slots[14] = null; emitSlot(bot, -1, stack('cobblestone', 4), -1); emitSlot(bot, 14, absent, 10); }
    else if (s === 0 && hWin.selectedItem) {
      hWin.selectedItem = null; hWin.slots[0] = { name: 'cobblestone', count: 4 }; emitSlot(bot, -1, absent, -1); emitSlot(bot, 0, stack('cobblestone', 4), 10);
      setImmediate(() => { hWin.slots[0] = { name: 'cobblestone', count: 2 }; emitSlot(bot, 0, stack('cobblestone', 2), 10); });
    }
  };
  assert.equal((await d.v5Window({ action: 'move', windowId: 10, from: 14, to: 0, count: 4, timeoutMs: 120 }, ctx())).status, 'ok');
  const yAc = new AbortController(); yAc.abort();
  await assert.rejects(d.v5Window({ action: 'move', windowId: 10, from: 15, to: 1, count: 2 }, ctx(1, { softYieldSignal: yAc.signal })), (e) => e.code === E.INTERRUPTED && /yielded/i.test(e.message));
  bot.clickWindow = async () => {};
  const emptyFail = await d.v5Window({ action: 'move', windowId: 10, from: 15, to: 1, count: 2, timeoutMs: 60 }, ctx());
  assert.deepEqual([emptyFail.status, emptyFail.reason, emptyFail.cursorUnknown], ['unconfirmed', 'window_move_unconfirmed', false]);
  // Direct inventoryClick prediction mismatch guard
  await d.operation(ctx(), async (op) => {
    const scope = d.inventoryWindow(hWin, op);
    hWin.slots[15] = { name: 'dirt', count: 1 };
    await assert.rejects(d.inventoryClick(scope, 15, 0, 0, null, null), { code: E.BODY_BUSY });
  });

  openFakeContainer(bot, { id: 11, title: 'ChestA', items: { 0: { name: 'stone', count: 4 } } });
  let swapWire = null;
  bot.clickWindow = async (s, b, m) => {
    await delay(10);
    openFakeContainer(bot, { id: 12, title: 'ChestB', items: { 0: { name: 'stone', count: 4 } } });
    swapWire = bot._client.write('window_click', { windowId: 12, slot: s, mouseButton: b, mode: m, stateId: 0, changedSlots: [], cursorItem: absent });
  };
  const swapped = await d.v5Window({ action: 'click', windowId: 11, slot: 0, button: 'left' }, ctx());
  assert.deepEqual([swapWire, swapped.status, swapped.reason], [false, 'blocked', 'window_stale']);
  bot.currentWindow = null; bot.emit('windowClose', { id: 12 }); emitContents(bot);

  // 4. v5Drop: toPlayer absent/visible + minimal single-drop clicks + excludedDropIds only
  bot.setSlot(9, 'stone', 64);
  const dropClicks = []; let rem = 64;
  bot.clickWindow = async (s, b, m) => {
    dropClicks.push([s, b, m]); rem--;
    const left = rem, eid = 600 + dropClicks.length;
    setImmediate(() => {
      bot.setSlot(s, left > 0 ? 'stone' : null, left);
      const ent = { id: eid, name: 'item', isValid: true, position: pos(0.5, 65, 0.5), metadata: { 8: true }, getDroppedItem: () => ({ name: 'stone', count: 1 }) };
      bot.entities[eid] = ent; bot.emit('entitySpawn', ent);
    });
  };
  assert.deepEqual([(await d.v5Drop({ slot: 9, item: 'stone', count: 2, toPlayer: 'MissingBuddy' }, ctx())).reason, dropClicks.length], ['player_not_visible', 0]);
  bot.entities[42] = { id: 42, uuid: 'buddy-uuid', type: 'player', name: 'Buddy', username: 'Buddy', isValid: true, position: pos(-3.5, 64, 0.5), width: 0.6, height: 1.8, eyeHeight: 1.62 };
  const dropOk = await d.v5Drop({ slot: 9, item: 'stone', count: 2, toPlayer: 'Buddy' }, ctx());
  assert.deepEqual([dropOk.status, dropOk.effects, dropOk.count, dropClicks, d.session.excludedDropIds.has(601), d.avoidDropZones], ['ok', FX.CONFIRMED, 2, [[9, 0, 4], [9, 0, 4]], true, undefined]);
});

// 8. TacticalContext hasGoldArmor with real PlayerSlots armorSlots + PlayerSlots.reset() clears seenIds
test('TacticalContext detects gold armor from real PlayerSlots armorSlots and mock slot maps', () => {
  const realLedger = new PlayerSlots();
  realLedger.apply({ registry: mcData }, { windowId: 0, slot: 8, item: stack('golden_boots', 1) }, false);
  const ctxSample = (ledger) => {
    const tc = new TacticalContext();
    const terrain = createTerrain({}, 63);
    tc.sample({
      epoch: 1, dimension: 'the_nether', now: 1000, revision: 1, ultrawarm: true,
      entity: { position: pos(0.5, 64, 0.5), yaw: 0, pitch: 0, width: 0.6, height: 1.8, eyeHeight: 1.62, onGround: true },
      terrain, world: null, query: null, ledger, data: mcData, drops: [], threatSample: { threats: [] },
    });
    return tc.read(1, 'the_nether');
  };
  assert.equal(ctxSample(realLedger)?.hasGoldArmor, true);
  assert.equal(ctxSample({ slots: new Map([[5, { name: 'golden_helmet', count: 1 }]]) })?.hasGoldArmor, true);
  assert.equal(ctxSample(new PlayerSlots())?.hasGoldArmor, false);
  realLedger.open(3); assert.equal(realLedger.seenIds.has(3), true);
  realLedger.reset(); assert.equal(realLedger.seenIds.size, 0);
  assert.deepEqual(['compass', 'recovery_compass', 'clock', 'writable_book', 'written_book'].map((n) => resolveMaxStackSize(n, null)), [64, 64, 64, 1, 16]);
  assert.equal(sanitizeCustomName(`  \x00Hello\x1bWorld\x7f ${'a'.repeat(80)}`), `HelloWorld ${'a'.repeat(53)}`);
  assert.equal(sanitizeCustomName('\x00\n\t  '), null);
  assert.equal(normalizeSlots({ 9: { name: 'oak_planks', count: 1, customName: '\x07Safe\x1fName' } }).storage.get(9).customName, 'SafeName');
  assert.equal(planRoomClear({ ledger: makeFullStorage({ name: 'beef', count: 4 }), terrain: createTerrain({}, 63), pos: pos(0.5, 64, 0.5) }).ok, true);
  assert.equal(planRoomClear({ ledger: makeFullStorage({ name: 'cooked_beef', count: 4 }), terrain: createTerrain({}, 63), pos: pos(0.5, 64, 0.5) }).ok, false);
});
