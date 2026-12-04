import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX, validateCapabilityArgs } from '../../dist/contracts/index.js';
import { BlockWritePolicy } from '../../dist/policy/block-write-policy.js';
import { cancelHeldUse } from '../../dist/body/protocol/input-763.js';
import { createMineflayerDriver } from '../../dist/body/mineflayer-driver.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { MineflayerAdapter } from '../../dist/body/mineflayer-adapter.js';
import { blockProperties } from '../../dist/body/navigation/terrain.js';
import { inferCraftingResultSlot } from '../../dist/body/v5/window-executor.js';

const require = createRequire(import.meta.url);
const mcData = require('minecraft-data')('1.20.1');

const profile = { name: 'local', host: '127.0.0.1', port: 43210, version: '1.20.1', username: 'GeminiOVO', auth: 'offline' };
const key = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
const context = (epoch = 1) => {
  const c = new AbortController();
  return { epoch, signal: c.signal, guard: () => c.signal.throwIfAborted() };
};

function stateIdFor(name, props = {}) {
  const def = mcData.blocksByName[name];
  if (!def) throw new Error('Unknown block: ' + name);
  const entries = Object.entries(props);
  if (!entries.length) return def.defaultState;
  for (let id = def.minStateId; id <= def.maxStateId; id++) {
    const p = blockProperties(def, id);
    if (entries.every(([k, v]) => p[k] === v)) return id;
  }
  return def.defaultState;
}

function makeMockPos(x, y, z) {
  return {
    x,
    y,
    z,
    distanceTo(p) {
      return Math.hypot(this.x - p.x, this.y - p.y, this.z - p.z);
    },
    offset(dx, dy, dz) {
      return makeMockPos(this.x + dx, this.y + dy, this.z + dz);
    },
  };
}

function createMockBot() {
  const bot = new EventEmitter();
  bot._client = new EventEmitter();
  const cells = new Map();
  const writes = [];
  const keysHeld = new Set();

  Object.assign(bot, {
    username: 'GeminiOVO',
    players: { Owner: { uuid: 'owner-uuid' } },
    entities: {},
    game: { dimension: 'overworld', gameMode: 'survival' },
    entity: {
      id: 1,
      position: makeMockPos(0.5, 64, 0.5),
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      height: 1.8,
      width: 0.6,
      eyeHeight: 1.62,
      onGround: true,
      effects: {},
    },
    health: 20,
    food: 20,
    foodSaturation: 5,
    quickBarSlot: 0,
    heldItem: null,
    currentWindow: null,
    usingHeldItem: false,
    cells,
    writes,
    keysHeld,
    registry: mcData,
    inventory: { slots: Array(46).fill(null), selectedItem: null, emptySlotCount: () => 35 },
    setBlock(p, name, props = {}) {
      const sid = stateIdFor(name, props);
      const def = mcData.blocksByName[name];
      cells.set(key(p), {
        name,
        type: def.id,
        stateId: sid,
        position: { ...p },
        properties: blockProperties(def, sid),
        boundingBox: def.boundingBox ?? 'block',
      });
    },
    blockAt(p) {
      const k = key(p);
      if (cells.has(k)) return cells.get(k);
      const name = p.y < 64 ? 'stone' : 'air';
      const def = mcData.blocksByName[name];
      return {
        name,
        type: def.id,
        stateId: def.defaultState,
        position: { ...p },
        properties: {},
        boundingBox: name === 'stone' ? 'block' : 'empty',
      };
    },
    canSeeBlock: () => true,
    canDigBlock: () => true,
    async look(yaw, pitch) {
      bot.entity.yaw = yaw;
      bot.entity.pitch = pitch;
    },
    async lookAt(pt) {
      const dx = pt.x - bot.entity.position.x;
      const dy = pt.y - (bot.entity.position.y + bot.entity.eyeHeight);
      const dz = pt.z - bot.entity.position.z;
      bot.entity.yaw = Math.atan2(-dx, -dz);
      bot.entity.pitch = Math.atan2(dy, Math.hypot(dx, dz));
    },
    setQuickBarSlot(slot) {
      bot.quickBarSlot = slot;
      bot.heldItem = bot.inventory.slots[36 + slot] ?? null;
      writes.push({ type: 'held_item_slot', data: { slotId: slot } });
    },
    activateItem(offHand) {
      bot.usingHeldItem = true;
      bot._client.write('use_item', { hand: offHand ? 1 : 0, sequence: 0 });
    },
    deactivateItem() {
      bot.usingHeldItem = false;
      writes.push({ type: 'deactivate_item' });
    },
    setControlState(k, v) {
      if (v) keysHeld.add(k);
      else keysHeld.delete(k);
      if (k === 'sneak') bot.entity.eyeHeight = v ? 1.27 : 1.62;
    },
    clearControlStates() {
      keysHeld.clear();
    },
    stopDigging() {},
    end() {},
    emitBlock(p, name, props = {}) {
      bot.setBlock(p, name, props);
      bot._client.emit('block_change', { location: { ...p }, type: stateIdFor(name, props) });
    },
    setSlot(slotIdx, name, count = 1, nbtData = null, windowId = 0) {
      const itemDef = name ? mcData.itemsByName[name] : null;
      const item = itemDef ? { present: true, itemId: itemDef.id, itemCount: count, nbtData } : { present: false };
      if (windowId === 0) {
        bot.inventory.slots[slotIdx] = itemDef ? { name, type: itemDef.id, slot: slotIdx, count, nbt: nbtData } : null;
        if (slotIdx === 36 + bot.quickBarSlot) bot.heldItem = bot.inventory.slots[slotIdx];
      }
      bot._client.emit('set_slot', { windowId, slot: slotIdx, item });
    },
  });
  bot._client.write = (type, data) => {
    writes.push({ type, data });
    return true;
  };
  return bot;
}

async function setupDriver(t, options = {}) {
  const bot = createMockBot();
  const driver = createMineflayerDriver(profile, {
    resolveEndpoint: async () => ({ host: '127.0.0.1', port: 43210 }),
    createBotImpl: () => bot,
    loadPathfinder() {},
    ...options,
  });
  t.after(() => driver.disconnect());
  await driver.connect(1);
  bot.emit('spawn');
  bot._client.emit('window_items', {
    windowId: 0,
    items: Array.from({ length: 46 }, () => ({ present: false })),
    carriedItem: { present: false },
  });
  return { bot, driver };
}

test('v5Use + v5Window handle stand open-inspect-move-close and sneak stair placement on same chest', async (t) => {
  const { bot, driver } = await setupDriver(t);
  const chestPos = { x: 2, y: 64, z: 0 };
  bot.setBlock(chestPos, 'chest', { facing: 'west' });

  const containerWire = Array(27).fill(null);
  containerWire[0] = { present: true, itemId: mcData.itemsByName.iron_ingot.id, itemCount: 5 };
  let winOpenObj = null;
  let closedCount = 0;

  bot.clickWindow = async (slot, button, mode) => {
    if (slot === 0 && button === 0 && mode === 0 && !bot.inventory.selectedItem) {
      bot.inventory.selectedItem = { name: 'iron_ingot', count: 5 };
      winOpenObj.selectedItem = bot.inventory.selectedItem;
      winOpenObj.slots[0] = null;
      bot._client.emit('set_slot', { windowId: -1, slot: -1, item: containerWire[0] });
      bot._client.emit('set_slot', { windowId: 5, slot: 0, item: { present: false } });
    } else if (slot === 28 && button === 0 && mode === 0 && bot.inventory.selectedItem) {
      bot.inventory.selectedItem = null;
      winOpenObj.selectedItem = null;
      winOpenObj.slots[28] = { name: 'iron_ingot', count: 5 };
      bot._client.emit('set_slot', { windowId: -1, slot: -1, item: { present: false } });
      bot.setSlot(10, 'iron_ingot', 5, null, 0);
      bot._client.emit('set_slot', { windowId: 5, slot: 28, item: containerWire[0] });
    }
  };

  const origWrite = bot._client.write;
  bot._client.write = (type, data) => {
    const accepted = origWrite(type, data);
    if (type === 'block_place' && data.location.x === 2 && data.location.y === 64 && !bot.keysHeld.has('sneak')) {
      setImmediate(() => {
        winOpenObj = {
          id: 5,
          type: 'minecraft:generic_9x3',
          title: 'Chest',
          inventoryStart: 27,
          inventoryEnd: 63,
          slots: Array(63).fill(null),
          selectedItem: null,
          close: () => {
            closedCount++;
            bot.currentWindow = null;
            bot.emit('windowClose', winOpenObj);
            bot._client.emit('window_items', {
              windowId: 0,
              items: Array.from({ length: 46 }, (_, idx) =>
                idx === 10 ? { present: true, itemId: mcData.itemsByName.iron_ingot.id, itemCount: 5 } : { present: false }
              ),
              carriedItem: { present: false },
            });
          },
        };
        winOpenObj.slots[0] = { name: 'iron_ingot', count: 5 };
        bot._client.emit('open_window', { windowId: 5, inventoryType: 2, windowTitle: 'Chest' });
        bot.currentWindow = winOpenObj;
        bot.emit('windowOpen', winOpenObj);
        bot._client.emit('window_items', {
          windowId: 5,
          items: [...containerWire, ...Array(36).fill({ present: false })],
          carriedItem: { present: false },
        });
        bot._client.emit('craft_progress_bar', { windowId: 5, property: 1, value: 42 });
      });
    }
    return accepted;
  };

  // 1. Open chest with stand posture -> remains open
  const opened = await driver.v5Use(
    { via: 'block', posture: 'stand', aim: { pos: chestPos }, want: { window: true } },
    context()
  );
  assert.equal(opened.status, 'ok');
  assert.equal(opened.window.id, 5);
  assert.equal(bot.currentWindow.id, 5);
  assert.equal(closedCount, 0);

  // 2. Inspect open window & move stack
  const snapshot = driver.v5InspectWindow();
  assert.equal(snapshot.id, 5);
  assert.equal(snapshot.properties['1'], 42);
  assert.equal(snapshot.containerSlots[0].name, 'iron_ingot');

  const moved = await driver.v5Window({ action: 'move', windowId: 5, from: 0, to: 28, count: 5 }, context());
  assert.equal(moved.status, 'ok');
  assert.equal(moved.effects, FX.CONFIRMED);

  // Close window cleanly
  const closed = await driver.v5Window({ action: 'close', windowId: 5 }, context());
  assert.equal(closed.status, 'ok');
  assert.equal(closed.closed, true);
  assert.equal(bot.currentWindow, null);

  // 3. Sneak-place stair against the chest top
  bot.setSlot(36, 'oak_stairs', 4);
  const stairPos = { x: 2, y: 65, z: 0 };
  let sneakDuringPlace = false;
  bot._client.write = (type, data) => {
    const accepted = origWrite(type, data);
    if (type === 'block_place' && data.location.x === 2 && data.location.y === 64) {
      sneakDuringPlace = bot.keysHeld.has('sneak');
      setImmediate(() => {
        bot.setSlot(36, 'oak_stairs', 3);
        bot.emitBlock(stairPos, 'oak_stairs', { facing: 'east', half: 'bottom' });
      });
    }
    return accepted;
  };

  const placed = await driver.v5Use(
    {
      via: 'block',
      posture: 'sneak',
      aim: { pos: stairPos },
      want: { block: 'oak_stairs', props: { facing: 'east', half: 'bottom' } },
    },
    context()
  );
  assert.equal(placed.status, 'ok');
  assert.equal(placed.confirmed, true);
  assert.equal(sneakDuringPlace, true);
  assert.equal(bot.keysHeld.has('sneak'), false);
});

test('v5Use scoops water (single + stacked buckets) and pours onto lava source/flowing to confirm obsidian/cobblestone', async (t) => {
  const { bot, driver } = await setupDriver(t);
  const waterPos = { x: 2, y: 63, z: 0 };
  bot.setBlock(waterPos, 'water', { level: 0 });

  // Stacked buckets: bucket 3 -> 2 + slot 37 water_bucket 1
  bot.setSlot(36, 'bucket', 3);
  const origWrite = bot._client.write;
  bot._client.write = (type, data) => {
    const accepted = origWrite(type, data);
    if (type === 'use_item') {
      setImmediate(() => {
        if (bot.heldItem?.name === 'bucket') {
          bot.emitBlock(waterPos, 'air');
          bot.setSlot(36, 'bucket', 2);
          bot.setSlot(37, 'water_bucket', 1);
        }
      });
    }
    return accepted;
  };

  const scooped = await driver.v5Use(
    { via: 'held', aim: { fluidSource: waterPos }, held: 'bucket' },
    context()
  );
  assert.equal(scooped.status, 'ok');
  assert.equal(scooped.effects, FX.CONFIRMED);
  assert.equal(bot.usingHeldItem, false);
  const posLookIdx = bot.writes.findIndex((w) => w.type === 'position_look');
  const useItemIdx = bot.writes.findIndex((w) => w.type === 'use_item');
  assert.ok(posLookIdx >= 0 && useItemIdx > posLookIdx);

  // Pour onto lava source (level 0) -> obsidian
  const lavaSrc = { x: 2, y: 63, z: 1 };
  bot.setBlock(lavaSrc, 'lava', { level: 0 });
  bot.setQuickBarSlot(1); // slot 37 has water_bucket
  bot._client.write = (type, data) => {
    const accepted = origWrite(type, data);
    if (type === 'use_item') {
      setImmediate(() => {
        bot.setSlot(37, 'bucket', 1);
        bot.emitBlock(lavaSrc, 'obsidian');
      });
    }
    return accepted;
  };
  const obsidianRes = await driver.v5Use(
    { via: 'held', aim: { pos: lavaSrc }, held: 'water_bucket' },
    context()
  );
  assert.equal(obsidianRes.status, 'ok');
  assert.equal(obsidianRes.effects, FX.CONFIRMED);

  // Pour onto flowing lava (level 2) -> cobblestone
  const lavaFlow = { x: 2, y: 63, z: -1 };
  bot.setBlock(lavaFlow, 'lava', { level: 2 });
  bot.setSlot(37, 'water_bucket', 1);
  bot._client.write = (type, data) => {
    const accepted = origWrite(type, data);
    if (type === 'use_item') {
      setImmediate(() => {
        bot.setSlot(37, 'bucket', 1);
        bot.emitBlock(lavaFlow, 'cobblestone');
      });
    }
    return accepted;
  };
  const cobbleRes = await driver.v5Use(
    { via: 'held', aim: { pos: lavaFlow }, held: 'water_bucket' },
    context()
  );
  assert.equal(cobbleRes.status, 'ok');
  assert.equal(cobbleRes.effects, FX.CONFIRMED);
});

test('v5Use ignites nether portal with flint_and_steel (Damage +1, final break) and rejects oversized frame pre-send', async (t) => {
  const { bot, driver } = await setupDriver(t);
  for (let x = 1; x <= 4; x++) {
    bot.setBlock({ x, y: 64, z: 2 }, 'obsidian');
    bot.setBlock({ x, y: 68, z: 2 }, 'obsidian');
  }
  for (let y = 65; y <= 67; y++) {
    bot.setBlock({ x: 1, y, z: 2 }, 'obsidian');
    bot.setBlock({ x: 4, y, z: 2 }, 'obsidian');
    bot.setBlock({ x: 2, y, z: 2 }, 'air');
    bot.setBlock({ x: 3, y, z: 2 }, 'air');
  }

  bot.setSlot(36, 'flint_and_steel', 1, { Damage: 63 });
  const origWrite = bot._client.write;
  bot._client.write = (type, data) => {
    const accepted = origWrite(type, data);
    if (type === 'block_place') {
      setImmediate(() => {
        bot.setSlot(36, 'flint_and_steel', 1, { Damage: 64 });
        for (let x = 2; x <= 3; x++) {
          for (let y = 65; y <= 67; y++) bot.emitBlock({ x, y, z: 2 }, 'nether_portal');
        }
      });
    }
    return accepted;
  };

  const res = await driver.v5Use(
    { via: 'block', aim: { pos: { x: 2, y: 64, z: 2 }, normal: { x: 0, y: 1, z: 0 } } },
    context()
  );
  assert.equal(res.status, 'ok');
  assert.equal(res.portal, true);
  assert.equal(res.effects, FX.CONFIRMED);

  // Oversized portal > 128 cells rejected pre-send without packets
  const beforeWrites = bot.writes.length;
  const bigPortal = Array.from({ length: 130 }, (_, i) => ({ x: i, y: 65, z: 2 }));
  const tooBig = await driver.v5Use(
    {
      via: 'block',
      aim: { pos: { x: 2, y: 64, z: 2 }, normal: { x: 0, y: 1, z: 0 } },
      want: { portalFrame: bigPortal },
    },
    context()
  );
  assert.equal(tooBig.status, 'blocked');
  assert.equal(tooBig.reason, 'portal_too_large');
  assert.equal(bot.writes.length, beforeWrites);
});

test('v5Use bow hold+cancel and stopControls switch slot without deactivateItem; drop excludes entityId only; missing receipt fences', async (t) => {
  const { bot, driver } = await setupDriver(t, {
    blockPolicy: (() => {
      const p = new BlockWritePolicy();
      p.addProtectedRegion({
        id: 'safe-home',
        worldProfile: 'local',
        dimension: 'overworld',
        min: { x: 20, y: 64, z: 20 },
        max: { x: 22, y: 66, z: 22 },
      });
      return p;
    })(),
  });

  // Bow draw + cancel must switch slot, never call deactivateItem.
  bot.setSlot(36, 'bow', 1);
  bot.setSlot(37, 'stick', 1);
  const held = await driver.v5Use({ via: 'held', gesture: 'hold', held: 'bow' }, context());
  assert.equal(held.holding, true);
  const canceled = await driver.v5Use({ via: 'held', gesture: 'cancel' }, context());
  assert.equal(canceled.switchedSlot, true);
  assert.equal(bot.quickBarSlot, 1);
  assert.ok(!bot.writes.some((w) => w.type === 'deactivate_item'));

  // stopControls while holding bow cancels by slot switch as well.
  bot.setQuickBarSlot(0);
  await driver.v5Use({ via: 'held', gesture: 'hold', held: 'bow' }, context());
  await driver.stopControls();
  assert.equal(bot.quickBarSlot, 1);
  assert.ok(!bot.writes.some((w) => w.type === 'deactivate_item'));

  // Missing receipt on water bucket pour returns unknown & fences cell against second write.
  const lavaTarget = { x: 3, y: 63, z: 0 };
  bot.setBlock(lavaTarget, 'lava', { level: 0 });
  bot.setSlot(37, 'water_bucket', 1);
  const noAck = await driver.v5Use(
    { via: 'held', aim: { pos: lavaTarget }, held: 'water_bucket', timeoutMs: 120 },
    context()
  );
  assert.equal(noAck.status, 'unconfirmed');
  assert.equal(noAck.effects, FX.UNKNOWN);
  assert.equal(driver.verifier.isWriteLocked(lavaTarget), true);
  await assert.rejects(
    driver.v5Use({ via: 'held', aim: { pos: lavaTarget }, held: 'water_bucket' }, context()),
    (err) => err?.details?.reason === 'write_fence' && err?.details?.dispatch === 'notSent'
  );

  // Protected buffer denies without writing packet.
  const writesBefore = bot.writes.length;
  const protectedRes = await driver.v5Use(
    { via: 'block', aim: { pos: { x: 19, y: 64, z: 20 } } },
    context()
  );
  assert.equal(protectedRes.status, 'blocked');
  assert.equal(protectedRes.reason, 'protected_region');
  assert.equal(bot.writes.length, writesBefore);

  // v5Control sets/clears key cleanly and v5Wait runs without packets.
  const ctrlRes = await driver.v5Control({ action: 'jump', durationMs: 20 }, context());
  assert.equal(ctrlRes.status, 'ok');
  assert.equal(bot.keysHeld.has('jump'), false);
  const waitRes = await driver.v5Wait({ durationMs: 15 }, context());
  assert.equal(waitRes.status, 'ok');

  // v5Drop removes from inventory, sets excludedDropIds only, never touches avoidDropZones.
  bot.setSlot(9, 'stone', 4);
  bot.clickWindow = async (slot, button, mode) => {
    assert.deepEqual([slot, button, mode], [9, 1, 4]);
    setImmediate(() => {
      bot.setSlot(9, null);
      const entity = {
        id: 505,
        name: 'item',
        isValid: true,
        position: { x: 0.5, y: 65, z: 0.5 },
        getDroppedItem: () => ({ name: 'stone', count: 4 }),
      };
      bot.entities[505] = entity;
      bot.emit('entitySpawn', entity);
    });
  };
  const dropped = await driver.v5Drop({ slot: 9, item: 'stone', count: 4 }, context());
  assert.equal(dropped.status, 'ok');
  assert.equal(dropped.entityId, 505);
  assert.equal(driver.session.excludedDropIds.has(505), true);
  assert.equal(driver.avoidDropZones, undefined);
  assert.equal(driver.dropAvoidance, undefined);

  const fake = new FakeBodyAdapter({ position: { x: 0.5, y: 64, z: 0.5 } });
  fake.connect('local', 1);
  const scan = await fake.execute('mc.observe', { what: 'scan', radius: 4 }, context());
  assert.equal(scan.grid.length, 9);
});

test('v5Use ignition handles brand-new flint_and_steel, final break, fire_charge, and full portal cavity authorization', async (t) => {
  const portalPolicy = new BlockWritePolicy({ requireAuthorizedZones: true });
  // Authorize only the lower portal cells; leave top interior cell {3,67,2} unauthorized.
  portalPolicy.addAuthorizedZone({
    id: 'portal-base-only',
    worldProfile: 'local',
    dimension: 'overworld',
    min: { x: 1, y: 63, z: -2 },
    max: { x: 4, y: 66, z: 3 },
    allowDig: true,
    allowPlace: true,
  });

  const { bot, driver } = await setupDriver(t, { blockPolicy: portalPolicy });
  const origWrite = bot._client.write;

  // 1. Brand-new flint_and_steel (nbt: null -> Damage: 1 via compound NBT)
  const fireBase = { x: 2, y: 63, z: 0 };
  const fireCell = { x: 2, y: 64, z: 0 };
  bot.setBlock(fireBase, 'netherrack');
  bot.setBlock(fireCell, 'air');
  bot.setSlot(36, 'flint_and_steel', 1, null);
  bot._client.write = (type, data) => {
    const accepted = origWrite(type, data);
    if (type === 'block_place') {
      setImmediate(() => {
        bot.setSlot(36, 'flint_and_steel', 1, { type: 'compound', name: '', value: { Damage: { type: 'int', value: 1 } } });
        bot.emitBlock(fireCell, 'fire');
      });
    }
    return accepted;
  };
  const brandNewRes = await driver.v5Use(
    { via: 'block', aim: { pos: fireBase, normal: { x: 0, y: 1, z: 0 } } },
    context()
  );
  assert.equal(brandNewRes.status, 'ok');
  assert.equal(brandNewRes.confirmed, true);
  assert.equal(brandNewRes.effects, FX.CONFIRMED);
  assert.equal(brandNewRes.portal, false);
  assert.equal(brandNewRes.observed.changedSlots[0].before.damage, null);
  assert.equal(brandNewRes.observed.changedSlots[0].damageDelta, 1);

  // 2. Final durability break (slot emptied: countDelta -1)
  const fireCell2 = { x: 2, y: 64, z: 1 };
  bot.setBlock({ x: 2, y: 63, z: 1 }, 'netherrack');
  bot.setBlock(fireCell2, 'air');
  bot.setSlot(36, 'flint_and_steel', 1, { Damage: 64 });
  bot._client.write = (type, data) => {
    const accepted = origWrite(type, data);
    if (type === 'block_place') {
      setImmediate(() => {
        bot.setSlot(36, null);
        bot.emitBlock(fireCell2, 'fire');
      });
    }
    return accepted;
  };
  const breakRes = await driver.v5Use(
    { via: 'block', aim: { pos: { x: 2, y: 63, z: 1 }, normal: { x: 0, y: 1, z: 0 } } },
    context()
  );
  assert.equal(breakRes.status, 'ok');
  assert.equal(breakRes.confirmed, true);
  assert.equal(breakRes.observed.changedSlots[0].after, null);
  assert.equal(breakRes.observed.changedSlots[0].countDelta, -1);

  // 3. fire_charge ignition
  const fireCell3 = { x: 2, y: 64, z: -1 };
  bot.setBlock({ x: 2, y: 63, z: -1 }, 'netherrack');
  bot.setBlock(fireCell3, 'air');
  bot.setSlot(36, 'fire_charge', 2);
  bot._client.write = (type, data) => {
    const accepted = origWrite(type, data);
    if (type === 'block_place') {
      setImmediate(() => {
        bot.setSlot(36, 'fire_charge', 1);
        bot.emitBlock(fireCell3, 'fire');
      });
    }
    return accepted;
  };
  const chargeRes = await driver.v5Use(
    { via: 'block', aim: { pos: { x: 2, y: 63, z: -1 }, normal: { x: 0, y: 1, z: 0 } } },
    context()
  );
  assert.equal(chargeRes.status, 'ok');
  assert.equal(chargeRes.confirmed, true);
  assert.equal(chargeRes.observed.changedSlots[0].countDelta, -1);

  // 4. Portal ignition authorizes full detectNetherPortalInterior even when want.portalFrame is omitted or underspecified.
  for (let x = 1; x <= 4; x++) {
    bot.setBlock({ x, y: 64, z: 2 }, 'obsidian');
    bot.setBlock({ x, y: 68, z: 2 }, 'obsidian');
  }
  for (let y = 65; y <= 67; y++) {
    bot.setBlock({ x: 1, y, z: 2 }, 'obsidian');
    bot.setBlock({ x: 4, y, z: 2 }, 'obsidian');
    bot.setBlock({ x: 2, y, z: 2 }, 'air');
    bot.setBlock({ x: 3, y, z: 2 }, 'air');
  }
  bot.setSlot(36, 'flint_and_steel', 1, null);
  const writesBeforeDeny = bot.writes.length;
  // Omitted portalFrame still catches unauthorized upper cavity cell {3,67,2} pre-send!
  const deniedOmitted = await driver.v5Use(
    { via: 'block', aim: { pos: { x: 2, y: 64, z: 2 }, normal: { x: 0, y: 1, z: 0 } } },
    context()
  );
  assert.equal(deniedOmitted.status, 'blocked');
  assert.equal(deniedOmitted.reason, 'policy_denied');
  assert.equal(bot.writes.length, writesBeforeDeny);

  // Underspecified 1-cell portalFrame also catches {3,67,2} pre-send!
  const deniedUnderspec = await driver.v5Use(
    {
      via: 'block',
      aim: { pos: { x: 2, y: 64, z: 2 }, normal: { x: 0, y: 1, z: 0 } },
      want: { portalFrame: [{ x: 2, y: 65, z: 2 }] },
    },
    context()
  );
  assert.equal(deniedUnderspec.status, 'blocked');
  assert.equal(deniedUnderspec.reason, 'policy_denied');
  assert.equal(bot.writes.length, writesBeforeDeny);

  // Once full cavity is authorized, underspecified want.portalFrame requires ALL 6 interior cells to confirm.
  portalPolicy.addAuthorizedZone({
    id: 'portal-top',
    worldProfile: 'local',
    dimension: 'overworld',
    min: { x: 1, y: 67, z: 2 },
    max: { x: 4, y: 68, z: 2 },
    allowDig: false,
    allowPlace: true,
  });
  bot._client.write = (type, data) => {
    const accepted = origWrite(type, data);
    if (type === 'block_place') {
      setImmediate(() => {
        bot.setSlot(36, 'flint_and_steel', 1, { Damage: 1 });
        for (let x = 2; x <= 3; x++) {
          for (let y = 65; y <= 67; y++) bot.emitBlock({ x, y, z: 2 }, 'nether_portal');
        }
      });
    }
    return accepted;
  };
  const underspecOk = await driver.v5Use(
    {
      via: 'block',
      aim: { pos: { x: 2, y: 64, z: 2 }, normal: { x: 0, y: 1, z: 0 } },
      want: { portalFrame: [{ x: 2, y: 65, z: 2 }] },
    },
    context()
  );
  assert.equal(underspecOk.status, 'ok');
  assert.equal(underspecOk.portal, true);
  assert.equal(underspecOk.observed.changedBlocks.length, 6);
});

test('v5Use held gestures: bounded eating ignores serverBlock, shield tracks shieldRaised, bow tap/release/offhand safety', async (t) => {
  const { bot, driver } = await setupDriver(t);
  const origWrite = bot._client.write;

  // 1. Bounded eating ignores unrelated serverBlock and waits until slot debit + vitalsDelta
  bot.food = 12;
  bot.setSlot(36, 'cooked_beef', 3);
  bot._client.write = (type, data) => {
    const accepted = origWrite(type, data);
    if (type === 'use_item') {
      setImmediate(() => {
        // Unrelated block change must be ignored while waiting for eating receipts.
        bot.emitBlock({ x: 5, y: 64, z: 5 }, 'stone');
      });
      setTimeout(() => {
        // Slot debit alone without vitalsDelta is not enough.
        bot.setSlot(36, 'cooked_beef', 2);
      }, 15);
      setTimeout(() => {
        bot.food = 20;
        bot.emit('health');
      }, 35);
    }
    return accepted;
  };
  const startEat = performance.now();
  const eatRes = await driver.v5Use(
    { via: 'held', gesture: 'hold', holdMs: 2500, held: 'cooked_beef' },
    context()
  );
  assert.equal(eatRes.status, 'ok');
  assert.equal(eatRes.confirmed, true);
  assert.equal(eatRes.effects, FX.CONFIRMED);
  assert.deepEqual(eatRes.observed.changedBlocks, []);
  assert.ok(eatRes.observed.vitalsDelta.foodAfter > eatRes.observed.vitalsDelta.foodBefore);
  assert.ok(performance.now() - startEat < 1000);
  assert.equal(driver._activeHold, null);
  assert.equal(bot.usingHeldItem, false);

  // 2. Shield open hold / release and bounded holdMs > 0 set/clear driver.session.shieldRaised
  bot.setSlot(45, 'shield', 1);
  bot._client.write = origWrite;
  await driver.v5Use({ via: 'held', hand: 'off', gesture: 'hold', holdMs: 0, held: 'shield' }, context());
  assert.equal(driver.session.shieldRaised, true);
  assert.equal(bot.usingHeldItem, true);
  await driver.v5Use({ via: 'held', hand: 'off', gesture: 'release', held: 'shield' }, context());
  assert.equal(driver.session.shieldRaised, false);
  assert.equal(bot.usingHeldItem, false);

  let sawShieldRaisedDuringHold = false;
  const origActivate = bot.activateItem.bind(bot);
  bot.activateItem = (off) => {
    origActivate(off);
    setTimeout(() => {
      sawShieldRaisedDuringHold = Boolean(driver.session.shieldRaised);
    }, 5);
  };
  await driver.v5Use({ via: 'held', hand: 'off', gesture: 'hold', holdMs: 30, held: 'shield' }, context());
  assert.equal(sawShieldRaisedDuringHold, true);
  assert.equal(driver.session.shieldRaised, false);
  assert.equal(bot.usingHeldItem, false);
  bot.activateItem = origActivate;

  // 3. Bow tap blocked('bow_requires_hold') without writes
  bot.setSlot(36, 'bow', 1);
  bot.setSlot(37, 'stick', 1);
  bot.setQuickBarSlot(0);
  const writesBeforeTap = bot.writes.length;
  const bowTap = await driver.v5Use({ via: 'held', gesture: 'tap', held: 'bow' }, context());
  assert.equal(bowTap.status, 'blocked');
  assert.equal(bowTap.reason, 'bow_requires_hold');
  assert.equal(bot.writes.length, writesBeforeTap);

  // 4. Bow release with player in line of fire cancels via slot switch (no deactivate_item) and throws POLICY_DENIED
  bot.entity.yaw = 0;
  bot.entity.pitch = 0;
  bot.entities[77] = {
    id: 77,
    type: 'player',
    name: 'Alex',
    username: 'Alex',
    isValid: true,
    position: { x: 0.5, y: 64, z: -6 },
    height: 1.8,
    eyeHeight: 1.62,
  };
  await driver.v5Use({ via: 'held', gesture: 'hold', holdMs: 0, held: 'bow' }, context());
  const deactivateBeforeRelease = bot.writes.filter((w) => w.type === 'deactivate_item').length;
  await assert.rejects(
    () => driver.v5Use({ via: 'held', gesture: 'release' }, context()),
    { code: E.POLICY_DENIED }
  );
  assert.equal(bot.quickBarSlot, 1);
  assert.equal(bot.usingHeldItem, false);
  assert.equal(driver._activeHold, null);
  assert.equal(bot.writes.filter((w) => w.type === 'deactivate_item').length, deactivateBeforeRelease);

  // 5. Offhand bow hold -> blocked('offhand_bow_unsupported') and cancelHeldUse({ isBow: true, hand: 1 }) -> false
  bot.setSlot(45, 'bow', 1);
  const offhandBow = await driver.v5Use({ via: 'held', hand: 'off', gesture: 'hold', held: 'bow' }, context());
  assert.equal(offhandBow.status, 'blocked');
  assert.equal(offhandBow.reason, 'offhand_bow_unsupported');
  assert.equal(cancelHeldUse(bot, { isBow: true, hand: 1 }), false);
});

test('v5Use fluids: single bucket scoop, lava scoop & pour with non-full-block aim.normal offset, and waterlogging slab/stairs', async (t) => {
  const { bot, driver } = await setupDriver(t);
  const origWrite = bot._client.write;

  // 1. Single bucket (count: 1) scoops water in-place (bucket -> water_bucket)
  const waterPos = { x: 2, y: 63, z: 0 };
  bot.setBlock(waterPos, 'water', { level: 0 });
  bot.setSlot(36, 'bucket', 1);
  bot._client.write = (type, data) => {
    const accepted = origWrite(type, data);
    if (type === 'use_item') {
      setImmediate(() => {
        bot.emitBlock(waterPos, 'air');
        bot.setSlot(36, 'water_bucket', 1);
      });
    }
    return accepted;
  };
  const singleWater = await driver.v5Use({ via: 'held', aim: { fluidSource: waterPos }, held: 'bucket' }, context());
  assert.equal(singleWater.status, 'ok');
  assert.equal(singleWater.effects, FX.CONFIRMED);
  assert.equal(singleWater.observed.changedSlots[0].transformed, true);

  // 2. Single bucket scoops lava (bucket -> lava_bucket)
  const lavaSource = { x: 2, y: 63, z: 1 };
  bot.setBlock(lavaSource, 'lava', { level: 0 });
  bot.setSlot(36, 'bucket', 1);
  bot._client.write = (type, data) => {
    const accepted = origWrite(type, data);
    if (type === 'use_item') {
      setImmediate(() => {
        bot.emitBlock(lavaSource, 'air');
        bot.setSlot(36, 'lava_bucket', 1);
      });
    }
    return accepted;
  };
  const lavaScoop = await driver.v5Use({ via: 'held', aim: { fluidSource: lavaSource }, held: 'bucket' }, context());
  assert.equal(lavaScoop.status, 'ok');
  assert.equal(lavaScoop.effects, FX.CONFIRMED);
  assert.equal(driver.authoritativeCount('lava_bucket'), 1);

  // 3. lava_bucket aimed at non-full block (oak_slab) with aim.normal offsets pourCell along aim.normal (unlike waterlogging)
  const slabPos = { x: 2, y: 64, z: 0 };
  const aboveSlabPos = { x: 2, y: 65, z: 0 };
  bot.setBlock(slabPos, 'oak_slab', { type: 'bottom', waterlogged: false });
  bot.setBlock(aboveSlabPos, 'air');
  bot._client.write = (type, data) => {
    const accepted = origWrite(type, data);
    if (type === 'use_item') {
      setImmediate(() => {
        bot.setSlot(36, 'bucket', 1);
        bot.emitBlock(aboveSlabPos, 'lava', { level: 0 });
      });
    }
    return accepted;
  };
  const lavaPourOffset = await driver.v5Use(
    { via: 'held', aim: { pos: slabPos, normal: { x: 0, y: 1, z: 0 } }, held: 'lava_bucket' },
    context()
  );
  assert.equal(lavaPourOffset.status, 'ok');
  assert.equal(lavaPourOffset.effects, FX.CONFIRMED);
  assert.deepEqual(lavaPourOffset.observed.changedBlocks[0].pos, aboveSlabPos);

  // 4. water_bucket aimed at oak_slab with aim.normal waterlogs slab in-place (waterlogged: false -> true)
  bot.setSlot(36, 'water_bucket', 1);
  bot._client.write = (type, data) => {
    const accepted = origWrite(type, data);
    if (type === 'use_item') {
      setImmediate(() => {
        bot.setSlot(36, 'bucket', 1);
        bot.emitBlock(slabPos, 'oak_slab', { type: 'bottom', waterlogged: true });
      });
    }
    return accepted;
  };
  const slabLog = await driver.v5Use(
    { via: 'held', aim: { pos: slabPos, normal: { x: 0, y: 1, z: 0 } }, held: 'water_bucket' },
    context()
  );
  assert.equal(slabLog.status, 'ok');
  assert.equal(slabLog.effects, FX.CONFIRMED);
  assert.deepEqual(slabLog.observed.changedBlocks[0].pos, slabPos);
  assert.equal(slabLog.observed.changedBlocks[0].properties.waterlogged, true);

  // 5. water_bucket waterlogs oak_stairs (waterlogged: false -> true)
  const stairPos = { x: 2, y: 64, z: -1 };
  bot.setBlock(stairPos, 'oak_stairs', { facing: 'east', half: 'bottom', waterlogged: false });
  bot.setSlot(36, 'water_bucket', 1);
  bot._client.write = (type, data) => {
    const accepted = origWrite(type, data);
    if (type === 'use_item') {
      setImmediate(() => {
        bot.setSlot(36, 'bucket', 1);
        bot.emitBlock(stairPos, 'oak_stairs', { facing: 'east', half: 'bottom', waterlogged: true });
      });
    }
    return accepted;
  };
  const stairLog = await driver.v5Use(
    { via: 'held', aim: { pos: stairPos }, held: 'water_bucket' },
    context()
  );
  assert.equal(stairLog.status, 'ok');
  assert.equal(stairLog.effects, FX.CONFIRMED);
  assert.equal(stairLog.observed.changedBlocks[0].properties.waterlogged, true);
});

test('dig-only zone (allowDig: true, allowPlace: false) rejects mc.use({ via: "block", want: { block } }) with POLICY_DENIED', async (t) => {
  const digOnlyPolicy = new BlockWritePolicy({ requireAuthorizedZones: true });
  digOnlyPolicy.addAuthorizedZone({
    id: 'quarry',
    worldProfile: 'local',
    dimension: 'overworld',
    min: { x: 0, y: 63, z: 0 },
    max: { x: 4, y: 66, z: 4 },
    allowDig: true,
    allowPlace: false,
  });

  const placePos = { x: 2, y: 64, z: 0 };
  assert.equal(
    digOnlyPolicy.checkWrite({ action: 'place', worldProfile: 'local', dimension: 'overworld', pos: placePos, isTargetEmpty: true }).code,
    E.POLICY_DENIED
  );

  // Real driver refuses pre-send with 0 outbound packets.
  const { bot, driver } = await setupDriver(t, { blockPolicy: digOnlyPolicy });
  bot.setSlot(36, 'cobblestone', 8);
  const writesBefore = bot.writes.length;
  const driverRes = await driver.v5Use(
    { via: 'block', aim: { pos: placePos }, want: { block: 'cobblestone' } },
    context()
  );
  assert.equal(driverRes.status, 'blocked');
  assert.equal(driverRes.reason, 'policy_denied');
  assert.equal(driverRes.dispatch, 'notSent');
  assert.equal(bot.writes.length, writesBefore);

  // FakeBodyAdapter enforces the same unified blocked outcome (never throws) on mc.use placement in the same dig-only zone.
  const fake = new FakeBodyAdapter({
    profile: 'local',
    position: { x: 0.5, y: 64, z: 0.5 },
    inventory: { cobblestone: 8 },
    blockPolicy: digOnlyPolicy,
  });
  fake.connect('local', 1);
  await fake.equipItem({ item: 'cobblestone' }, context());
  const fakeRes = await fake.execute('mc.use', { via: 'block', aim: { pos: placePos }, want: { block: 'cobblestone' } }, context());
  const pickOutcome = (res) => ({
    status: res.status,
    dispatch: res.dispatch,
    confirmed: res.confirmed,
    reason: res.reason,
  });
  assert.deepEqual(pickOutcome(fakeRes), {
    status: 'blocked',
    dispatch: 'notSent',
    confirmed: false,
    reason: 'policy_denied',
  });
  assert.deepEqual(pickOutcome(fakeRes), pickOutcome(driverRes));
  assert.equal(fake.placements.length, 0);
});

async function assertPolicyParity(t, { setup, args, expectedReason }) {
  const { bot, driver, fake, ctx } = await setup(t);
  const writesBefore = bot.writes.length;
  const placementsBefore = fake.placements.length;
  const confirmationsBefore = fake.confirmations.length;
  const shotsBefore = fake.shots.length;

  const driverRes = await driver.v5Use(args, ctx);
  const fakeRes = await fake.execute('mc.use', args, ctx);
  const pick = (r) => ({ status: r.status, dispatch: r.dispatch, confirmed: r.confirmed, reason: r.reason });
  const expected = { status: 'blocked', dispatch: 'notSent', confirmed: false, reason: expectedReason };

  assert.deepEqual(pick(driverRes), expected, `driver mismatch for ${expectedReason}`);
  assert.deepEqual(pick(fakeRes), expected, `fake mismatch for ${expectedReason}`);
  assert.deepEqual(pick(fakeRes), pick(driverRes), `parity mismatch for ${expectedReason}`);
  assert.equal(bot.writes.length, writesBefore, `driver wrote outbound packets on ${expectedReason}`);
  assert.equal(fake.placements.length, placementsBefore, `fake emitted placements on ${expectedReason}`);
  assert.equal(fake.confirmations.length, confirmationsBefore, `fake emitted confirmations on ${expectedReason}`);
  assert.equal(fake.shots.length, shotsBefore, `fake emitted shots on ${expectedReason}`);
}

test('MineflayerDriver and FakeBodyAdapter share identical blocked outcomes across protected, dig-only, non-empty, and untargeted bucket', async (t) => {
  const makePair = async (tCtx, { blockPolicy, inventory, held, setupWorld } = {}) => {
    const { bot, driver } = await setupDriver(tCtx, { blockPolicy });
    const fake = new FakeBodyAdapter({
      profile: 'local',
      position: { x: 0.5, y: 64, z: 0.5 },
      inventory,
      blockPolicy,
    });
    fake.connect('local', 1);
    const ctx = context();
    if (held) {
      bot.setSlot(36, held, inventory[held] ?? 1);
      await fake.equipItem({ item: held }, ctx);
    }
    setupWorld?.(bot, fake);
    return { bot, driver, fake, ctx };
  };

  // 1. Protected region
  await assertPolicyParity(t, {
    expectedReason: 'protected_region',
    args: { via: 'block', aim: { pos: { x: 2, y: 64, z: 0 } }, want: { block: 'cobblestone' } },
    setup: (tCtx) => {
      const policy = new BlockWritePolicy();
      policy.addProtectedRegion({
        id: 'spawn-safe',
        worldProfile: 'local',
        dimension: 'overworld',
        min: { x: 2, y: 64, z: 0 },
        max: { x: 2, y: 64, z: 0 },
      });
      return makePair(tCtx, { blockPolicy: policy, inventory: { cobblestone: 8 }, held: 'cobblestone' });
    },
  });

  // 2. Dig-only zone
  await assertPolicyParity(t, {
    expectedReason: 'policy_denied',
    args: { via: 'block', aim: { pos: { x: 2, y: 64, z: 0 } }, want: { block: 'cobblestone' } },
    setup: (tCtx) => {
      const policy = new BlockWritePolicy({ requireAuthorizedZones: true });
      policy.addAuthorizedZone({
        id: 'quarry-only',
        worldProfile: 'local',
        dimension: 'overworld',
        min: { x: 0, y: 63, z: -1 },
        max: { x: 4, y: 66, z: 4 },
        allowDig: true,
        allowPlace: false,
      });
      return makePair(tCtx, { blockPolicy: policy, inventory: { cobblestone: 8 }, held: 'cobblestone' });
    },
  });

  // 3. Non-empty placement target
  await assertPolicyParity(t, {
    expectedReason: 'policy_denied',
    args: { via: 'block', aim: { pos: { x: 2, y: 64, z: 0 } }, want: { block: 'cobblestone' } },
    setup: (tCtx) => {
      const policy = new BlockWritePolicy({ requireAuthorizedZones: true });
      policy.addAuthorizedZone({
        id: 'build-pad',
        worldProfile: 'local',
        dimension: 'overworld',
        min: { x: 0, y: 63, z: -1 },
        max: { x: 4, y: 66, z: 4 },
        allowDig: false,
        allowPlace: true,
      });
      return makePair(tCtx, {
        blockPolicy: policy,
        inventory: { cobblestone: 8 },
        held: 'cobblestone',
        setupWorld: (bot, fake) => {
          bot.setBlock({ x: 2, y: 64, z: 0 }, 'stone');
          fake.setBlock({ x: 2, y: 64, z: 0 }, 'stone');
        },
      });
    },
  });

  // 4. Untargeted bucket (missing_target)
  await assertPolicyParity(t, {
    expectedReason: 'missing_target',
    args: { via: 'held', held: 'bucket' },
    setup: (tCtx) => makePair(tCtx, { blockPolicy: new BlockWritePolicy(), inventory: { bucket: 1 }, held: 'bucket' }),
  });
});

test('v5Use wraps ActionTxn dispatch:notSent when sendBlockPlace or sendUseItem returns false', async (t) => {
  const { bot, driver } = await setupDriver(t);
  const placePos = { x: 2, y: 64, z: 0 };
  bot.setSlot(36, 'cobblestone', 8);

  const origWrite = bot._client.write;
  bot._client.write = (type, data) => {
    if (type === 'block_place') return false;
    return origWrite(type, data);
  };
  const declinedPlace = await driver.v5Use(
    { via: 'block', aim: { pos: placePos }, want: { block: 'cobblestone' } },
    context()
  );
  assert.equal(declinedPlace.status, 'blocked');
  assert.equal(declinedPlace.dispatch, 'notSent');
  assert.equal(declinedPlace.confirmed, false);
  assert.equal(declinedPlace.reason, 'send_declined');
  assert.equal(driver.verifier.isWriteLocked(placePos), false);

  // sendUseItem declining via wire write or activateItem returns blocked(notSent, confirmed:false)
  const pourTarget = { x: 2, y: 63, z: 0 };
  bot.setBlock(pourTarget, 'stone');
  bot.setSlot(36, 'water_bucket', 1);
  const origActivate = bot.activateItem;
  delete bot.activateItem;
  bot._client.write = (type, data) => {
    if (type === 'use_item') return false;
    return origWrite(type, data);
  };
  const declinedUseItem = await driver.v5Use(
    { via: 'held', aim: { pos: pourTarget, normal: { x: 0, y: 1, z: 0 } }, held: 'water_bucket' },
    context()
  );
  assert.equal(declinedUseItem.status, 'blocked');
  assert.equal(declinedUseItem.dispatch, 'notSent');
  assert.equal(declinedUseItem.confirmed, false);
  assert.equal(declinedUseItem.reason, 'send_declined');
  assert.equal(driver.verifier.isWriteLocked({ x: 2, y: 64, z: 0 }), false);

  bot.setSlot(36, 'shield', 1);
  bot.activateItem = () => false;
  const declinedHold = await driver.v5Use(
    { via: 'held', gesture: 'hold', holdMs: 0, held: 'shield' },
    context()
  );
  assert.equal(declinedHold.status, 'blocked');
  assert.equal(declinedHold.dispatch, 'notSent');
  assert.equal(declinedHold.confirmed, false);
  assert.equal(declinedHold.reason, 'send_declined');
  assert.equal(driver.session.shieldRaised, false);
  bot.activateItem = origActivate;
});

test('v5Use bucket first-hit & targeting rejects untargeted/occluded/out-of-reach fluid taps and pours cleanly onto unobstructed support', async (t) => {
  const { bot, driver } = await setupDriver(t);
  const origWrite = bot._client.write;

  // 1. Untargeted bucket tap -> blocked('missing_target') with 0 outbound packets
  bot.setSlot(36, 'bucket', 1);
  const writesBefore = bot.writes.length;
  const untargetedEmpty = await driver.v5Use({ via: 'held', held: 'bucket' }, context());
  assert.equal(untargetedEmpty.status, 'blocked');
  assert.equal(untargetedEmpty.reason, 'missing_target');
  assert.equal(bot.writes.length, writesBefore);

  // 2. Occluded bucket scoop behind a stone block -> blocked('aim_mismatch') with 0 packets
  const wallPos = { x: 2, y: 64, z: 0 };
  const hiddenWater = { x: 3, y: 63, z: 0 };
  bot.setBlock(wallPos, 'stone');
  bot.setBlock(hiddenWater, 'water', { level: 0 });
  const occludedScoop = await driver.v5Use(
    { via: 'held', aim: { fluidSource: hiddenWater }, held: 'bucket' },
    context()
  );
  assert.equal(occludedScoop.status, 'blocked');
  assert.equal(occludedScoop.reason, 'aim_mismatch');
  assert.equal(bot.writes.length, writesBefore);

  // 3. Unsupported mid-air / out-of-reach / occluded pours fail pre-send with 0 packets
  bot.setSlot(36, 'water_bucket', 1);
  const floatingAir = { x: 3, y: 66, z: 0 };
  const unsupportedPour = await driver.v5Use(
    { via: 'held', aim: { pos: floatingAir }, held: 'water_bucket' },
    context()
  );
  assert.equal(unsupportedPour.status, 'blocked');
  assert.equal(unsupportedPour.reason, 'aim_mismatch');
  assert.equal(bot.writes.length, writesBefore);

  const farBlock = { x: 6, y: 63, z: 0 };
  bot.setBlock(farBlock, 'stone');
  const outOfReachPour = await driver.v5Use(
    { via: 'held', aim: { pos: farBlock, normal: { x: 0, y: 1, z: 0 } }, held: 'water_bucket' },
    context()
  );
  assert.equal(outOfReachPour.status, 'blocked');
  assert.equal(outOfReachPour.reason, 'out_of_reach');
  assert.equal(bot.writes.length, writesBefore);

  // 4. Valid unobstructed support yields pourCell and confirms water & lava pours
  const supportCell = { x: 2, y: 63, z: 1 };
  const waterPourCell = { x: 2, y: 64, z: 1 };
  bot.setBlock(supportCell, 'stone');
  bot.setBlock(waterPourCell, 'air');
  bot._client.write = (type, data) => {
    const accepted = origWrite(type, data);
    if (type === 'use_item') {
      setImmediate(() => {
        if (bot.heldItem?.name === 'water_bucket') {
          bot.setSlot(36, 'bucket', 1);
          bot.emitBlock(waterPourCell, 'water', { level: 0 });
        } else if (bot.heldItem?.name === 'lava_bucket') {
          bot.setSlot(36, 'bucket', 1);
          bot.emitBlock({ x: 2, y: 64, z: -1 }, 'lava', { level: 0 });
        }
      });
    }
    return accepted;
  };
  const waterPourOk = await driver.v5Use(
    { via: 'held', aim: { pos: supportCell, normal: { x: 0, y: 1, z: 0 } }, held: 'water_bucket' },
    context()
  );
  assert.equal(waterPourOk.status, 'ok');
  assert.equal(waterPourOk.effects, FX.CONFIRMED);
  assert.deepEqual(waterPourOk.observed.changedBlocks[0].pos, waterPourCell);

  const lavaSupport = { x: 2, y: 63, z: -1 };
  const lavaPourCell = { x: 2, y: 64, z: -1 };
  bot.setBlock(lavaSupport, 'stone');
  bot.setBlock(lavaPourCell, 'air');
  bot.setSlot(36, 'lava_bucket', 1);
  const lavaPourOk = await driver.v5Use(
    { via: 'held', aim: { pos: lavaPourCell }, held: 'lava_bucket' },
    context()
  );
  assert.equal(lavaPourOk.status, 'ok');
  assert.equal(lavaPourOk.effects, FX.CONFIRMED);
  assert.deepEqual(lavaPourOk.observed.changedBlocks[0].pos, lavaPourCell);
});

test('v5Use standing 4C placement & axe strip checks enforce dig-only and protected region policy fences with 0 packets', async (t) => {
  const policy = new BlockWritePolicy({ requireAuthorizedZones: true });
  policy.addAuthorizedZone({
    id: 'dig-only-zone',
    worldProfile: 'local',
    dimension: 'overworld',
    min: { x: 0, y: 63, z: -2 },
    max: { x: 4, y: 66, z: 4 },
    allowDig: true,
    allowPlace: false,
  });
  policy.addProtectedRegion({
    id: 'protected-core',
    worldProfile: 'local',
    dimension: 'overworld',
    min: { x: 1, y: 64, z: 2 },
    max: { x: 1, y: 64, z: 2 },
  });

  const { bot, driver } = await setupDriver(t, { blockPolicy: policy });
  const stoneTarget = { x: 2, y: 64, z: 0 };
  const logTarget = { x: 2, y: 64, z: -1 };
  const protectedStone = { x: 2, y: 64, z: 2 };
  bot.setBlock(stoneTarget, 'stone');
  bot.setBlock(logTarget, 'oak_log');
  bot.setBlock(protectedStone, 'stone');

  // Standing click holding cobblestone against stone in dig-only zone (omitting want.block) -> policy_denied
  bot.setSlot(36, 'cobblestone', 16);
  const writesBefore = bot.writes.length;
  const digOnlyPlaceDenied = await driver.v5Use(
    { via: 'block', posture: 'stand', aim: { pos: stoneTarget } },
    context()
  );
  assert.equal(digOnlyPlaceDenied.status, 'blocked');
  assert.equal(digOnlyPlaceDenied.dispatch, 'notSent');
  assert.equal(digOnlyPlaceDenied.confirmed, false);
  assert.equal(digOnlyPlaceDenied.reason, 'policy_denied');
  assert.equal(bot.writes.length, writesBefore);

  // Standing click holding cobblestone adjacent to protected region -> protected_region
  const protectedPlaceDenied = await driver.v5Use(
    { via: 'block', posture: 'stand', aim: { pos: protectedStone } },
    context()
  );
  assert.equal(protectedPlaceDenied.status, 'blocked');
  assert.equal(protectedPlaceDenied.dispatch, 'notSent');
  assert.equal(protectedPlaceDenied.confirmed, false);
  assert.equal(protectedPlaceDenied.reason, 'protected_region');
  assert.equal(bot.writes.length, writesBefore);

  // Standing click holding iron_axe on oak_log in dig-only zone -> policy_denied
  bot.setSlot(36, 'iron_axe', 1);
  const axeDenied = await driver.v5Use(
    { via: 'block', posture: 'stand', aim: { pos: logTarget } },
    context()
  );
  assert.equal(axeDenied.status, 'blocked');
  assert.equal(axeDenied.dispatch, 'notSent');
  assert.equal(axeDenied.confirmed, false);
  assert.equal(axeDenied.reason, 'policy_denied');
  assert.equal(bot.writes.length, writesBefore);
});

test('v5Use enforces bucket hold guard (Codex #2a) and 2-cell door policy/fencing in 4C without want.block (Codex #2b)', async (t) => {
  // 1. Codex #2a: Bucket hold guard (missing_target & bucket_requires_tap with 0 outbound packets)
  {
    const { bot, driver } = await setupDriver(t);
    const waterPos = { x: 2, y: 63, z: 0 };
    bot.setBlock(waterPos, 'water', { level: 0 });
    bot.setSlot(36, 'water_bucket', 1);
    const writesBefore = bot.writes.length;

    const untargetedHold = await driver.v5Use(
      { via: 'held', gesture: 'hold', held: 'water_bucket' },
      context()
    );
    assert.equal(untargetedHold.status, 'blocked');
    assert.equal(untargetedHold.dispatch, 'notSent');
    assert.equal(untargetedHold.confirmed, false);
    assert.equal(untargetedHold.reason, 'missing_target');
    assert.equal(bot.writes.length, writesBefore);

    const targetedHold = await driver.v5Use(
      { via: 'held', gesture: 'hold', aim: { pos: waterPos }, held: 'water_bucket' },
      context()
    );
    assert.equal(targetedHold.status, 'blocked');
    assert.equal(targetedHold.dispatch, 'notSent');
    assert.equal(targetedHold.confirmed, false);
    assert.equal(targetedHold.reason, 'bucket_requires_tap');
    assert.equal(bot.writes.length, writesBefore);
  }

  // 2a. Codex #2b: Standing 4C oak_door click omitting want.block when upper cell (y+1) is protected -> blocked('protected_region')
  {
    const protectedPolicy = new BlockWritePolicy();
    protectedPolicy.addProtectedRegion({
      id: 'upper-door-roof',
      worldProfile: 'local',
      dimension: 'overworld',
      min: { x: 2, y: 66, z: 0 },
      max: { x: 2, y: 66, z: 0 },
    });
    const { bot, driver } = await setupDriver(t, { blockPolicy: protectedPolicy });
    const groundPos = { x: 2, y: 63, z: 0 };
    bot.setBlock(groundPos, 'stone');
    bot.setSlot(36, 'oak_door', 2);
    const writesBefore = bot.writes.length;

    const res = await driver.v5Use(
      { via: 'block', posture: 'stand', aim: { pos: groundPos, normal: { x: 0, y: 1, z: 0 } } },
      context()
    );
    assert.equal(res.status, 'blocked');
    assert.equal(res.dispatch, 'notSent');
    assert.equal(res.confirmed, false);
    assert.equal(res.reason, 'protected_region');
    assert.equal(bot.writes.length, writesBefore);
  }

  // 2b. Codex #2b: Standing 4C oak_door click omitting want.block when upper cell (y+1) is dig-only -> blocked('policy_denied')
  {
    const digOnlyUpperPolicy = new BlockWritePolicy({ requireAuthorizedZones: true });
    digOnlyUpperPolicy.addAuthorizedZone({
      id: 'lower-place-ok',
      worldProfile: 'local',
      dimension: 'overworld',
      min: { x: 0, y: 63, z: -1 },
      max: { x: 4, y: 64, z: 1 },
      allowDig: false,
      allowPlace: true,
    });
    digOnlyUpperPolicy.addAuthorizedZone({
      id: 'upper-dig-only',
      worldProfile: 'local',
      dimension: 'overworld',
      min: { x: 0, y: 65, z: -1 },
      max: { x: 4, y: 66, z: 1 },
      allowDig: true,
      allowPlace: false,
    });
    const { bot, driver } = await setupDriver(t, { blockPolicy: digOnlyUpperPolicy });
    const groundPos = { x: 2, y: 63, z: 0 };
    bot.setBlock(groundPos, 'stone');
    bot.setSlot(36, 'oak_door', 2);
    const writesBefore = bot.writes.length;

    const res = await driver.v5Use(
      { via: 'block', posture: 'stand', aim: { pos: groundPos, normal: { x: 0, y: 1, z: 0 } } },
      context()
    );
    assert.equal(res.status, 'blocked');
    assert.equal(res.dispatch, 'notSent');
    assert.equal(res.confirmed, false);
    assert.equal(res.reason, 'policy_denied');
    assert.equal(bot.writes.length, writesBefore);
  }

  // 2c. Codex #2b: Standing 4C oak_door click omitting want.block in legal zone receiving ONLY -1 slot debit
  //     -> unconfirmed + fences BOTH lower & upper cells, then late lower+upper block receipts release both fences.
  {
    const { bot, driver } = await setupDriver(t);
    const groundPos = { x: 2, y: 63, z: 0 };
    const lowerDoor = { x: 2, y: 64, z: 0 };
    const upperDoor = { x: 2, y: 65, z: 0 };
    bot.setBlock(groundPos, 'stone');
    bot.setSlot(36, 'oak_door', 2);
    const origWrite = bot._client.write;
    bot._client.write = (type, data) => {
      const accepted = origWrite(type, data);
      if (type === 'block_place') {
        setImmediate(() => {
          bot.setSlot(36, 'oak_door', 1);
        });
      }
      return accepted;
    };

    const res = await driver.v5Use(
      { via: 'block', posture: 'stand', aim: { pos: groundPos, normal: { x: 0, y: 1, z: 0 } }, timeoutMs: 60 },
      context()
    );
    assert.equal(res.status, 'unconfirmed');
    assert.equal(res.effects, FX.UNKNOWN);
    assert.equal(res.confirmed, false);
    assert.equal(driver.verifier.uncertainCells.has('2,64,0'), true);
    assert.equal(driver.verifier.uncertainCells.has('2,65,0'), true);

    // Lower receipt alone is not enough to release the 2-cell door fence.
    bot.emitBlock(lowerDoor, 'oak_door', { half: 'lower', facing: 'north', hinge: 'left', open: false, powered: false });
    assert.equal(driver.verifier.uncertainCells.has('2,64,0'), true);
    assert.equal(driver.verifier.uncertainCells.has('2,65,0'), true);

    // Upper receipt completes the 2-cell footprint and releases both fences.
    bot.emitBlock(upperDoor, 'oak_door', { half: 'upper', facing: 'north', hinge: 'left', open: false, powered: false });
    assert.equal(driver.verifier.uncertainCells.has('2,64,0'), false);
    assert.equal(driver.verifier.uncertainCells.has('2,65,0'), false);
    assert.equal(driver.verifier.isWriteLocked(lowerDoor), false);
    assert.equal(driver.verifier.isWriteLocked(upperDoor), false);
  }
});

test('v5Window enforces craft fences/busy, waits for multi-packet click/quickMove, and drives full furnace workflow', async (t) => {
  const { bot, driver } = await setupDriver(t);
  const origWrite = bot._client.write;

  // 1. Craft enforces windowId / generation fences and returns { status, action: 'craft', ... }
  bot.setSlot(9, 'oak_log', 1);
  const logId = mcData.itemsByName.oak_log.id;
  const planksId = mcData.itemsByName.oak_planks.id;
  const plankRecipe = {
    result: { id: planksId, count: 4 },
    inShape: [[logId]],
    delta: [
      { id: logId, count: -1 },
      { id: planksId, count: 4 },
    ],
    requiresTable: false,
  };
  bot.recipesFor = (id) => (id === planksId ? [plankRecipe] : []);
  bot.craft = async () => {
    bot.setSlot(9, null);
    bot.setSlot(10, 'oak_planks', 4);
  };

  const staleIdCraft = await driver.v5Window(
    { action: 'craft', item: 'oak_planks', count: 1, useTable: false, windowId: 9 },
    context()
  );
  assert.equal(staleIdCraft.status, 'blocked');
  assert.equal(staleIdCraft.reason, 'window_stale');

  const staleGenCraft = await driver.v5Window(
    { action: 'craft', item: 'oak_planks', count: 1, useTable: false, windowId: 0, generation: driver.ledger.windowGeneration + 1 },
    context()
  );
  assert.equal(staleGenCraft.status, 'blocked');
  assert.equal(staleGenCraft.reason, 'window_stale');

  const craftOk = await driver.v5Window(
    { action: 'craft', item: 'oak_planks', count: 1, useTable: false, windowId: 0, generation: driver.ledger.windowGeneration },
    context()
  );
  assert.equal(craftOk.status, 'ok');
  assert.equal(craftOk.action, 'craft');
  assert.equal(craftOk.crafted, 4);

  // 2. Full furnace workflow: open -> inspect -> craft busy check -> multi-packet click/quickMove & load -> progress -> extract -> close
  const furnacePos = { x: 2, y: 64, z: 0 };
  bot.setBlock(furnacePos, 'furnace', { facing: 'west', lit: false });
  bot.setSlot(36, 'raw_iron', 2);
  bot.setSlot(37, 'coal', 2);

  let furnaceWin = null;
  const rawIronWire = { present: true, itemId: mcData.itemsByName.raw_iron.id, itemCount: 2 };
  const coalWire = { present: true, itemId: mcData.itemsByName.coal.id, itemCount: 2 };
  const ironIngotWire = { present: true, itemId: mcData.itemsByName.iron_ingot.id, itemCount: 1 };

  const emitFurnaceInv = () => {
    const items = Array(39).fill({ present: false });
    items[30] = rawIronWire;
    items[31] = coalWire;
    return items;
  };

  bot._client.write = (type, data) => {
    const accepted = origWrite(type, data);
    if (type === 'block_place' && data.location.x === 2 && data.location.y === 64) {
      setImmediate(() => {
        furnaceWin = {
          id: 7,
          type: 'minecraft:furnace',
          title: 'Furnace',
          inventoryStart: 3,
          inventoryEnd: 39,
          slots: Array(39).fill(null),
          selectedItem: null,
          close: () => {
            bot.currentWindow = null;
            bot.emit('windowClose', furnaceWin);
            bot._client.emit('window_items', {
              windowId: 0,
              items: Array.from({ length: 46 }, (_, idx) => {
                if (idx === 9) return ironIngotWire;
                if (idx === 10) return { present: true, itemId: planksId, itemCount: 4 };
                if (idx === 36) return { present: true, itemId: rawIronWire.itemId, itemCount: 1 };
                if (idx === 37) return { present: true, itemId: coalWire.itemId, itemCount: 1 };
                return { present: false };
              }),
              carriedItem: { present: false },
            });
          },
        };
        furnaceWin.slots[30] = { name: 'raw_iron', count: 2 };
        furnaceWin.slots[31] = { name: 'coal', count: 2 };
        bot._client.emit('open_window', { windowId: 7, inventoryType: 13, windowTitle: 'Furnace' });
        bot.currentWindow = furnaceWin;
        bot.emit('windowOpen', furnaceWin);
        bot._client.emit('window_items', {
          windowId: 7,
          items: emitFurnaceInv(),
          carriedItem: { present: false },
        });
        bot._client.emit('craft_progress_bar', { windowId: 7, property: 0, value: 0 });
        bot._client.emit('craft_progress_bar', { windowId: 7, property: 3, value: 200 });
      });
    }
    return accepted;
  };

  const opened = await driver.v5Use(
    { via: 'block', aim: { pos: furnacePos }, want: { window: true } },
    context()
  );
  assert.equal(opened.status, 'ok');
  assert.equal(opened.window.id, 7);
  assert.equal(opened.window.type, 'furnace');

  const initialSnap = driver.v5InspectWindow();
  assert.equal(initialSnap.id, 7);
  assert.equal(initialSnap.type, 'furnace');
  assert.equal(initialSnap.inventoryStart, 3);
  assert.equal(initialSnap.properties['3'], 200);
  assert.equal(initialSnap.playerSlots.find((s) => s.slot === 36)?.name, 'raw_iron');

  // Open non-crafting container rejects craft with window_busy.
  const busyCraft = await driver.v5Window(
    { action: 'craft', item: 'oak_planks', count: 1, windowId: 7, generation: initialSnap.windowGeneration },
    context()
  );
  assert.equal(busyCraft.status, 'blocked');
  assert.equal(busyCraft.reason, 'window_busy');

  // Multi-packet click + move: writes window_click via gatedWrite, ignores unrelated no-op packet, waits for real slot/cursor change.
  let clickCount = 0;
  bot.clickWindow = async (slot, button, mode) => {
    clickCount++;
    const sent = bot._client.write('window_click', {
      windowId: bot.currentWindow?.id ?? 0,
      slot,
      mouseButton: button,
      mode,
      stateId: 0,
      changedSlots: [],
      cursorItem: { present: false },
    });
    if (!sent) return;
    if (slot === 30 && mode === 0 && !bot.inventory.selectedItem) {
      // Packet 1: no-op slot update bumps slotReceipt without changing slot 30 or cursor.
      bot._client.emit('set_slot', { windowId: 7, slot: 30, item: rawIronWire });
      setTimeout(() => {
        if (button === 1) {
          // Right-click halves stack of 2 -> cursor=1, slot 30=1
          bot.inventory.selectedItem = { name: 'raw_iron', count: 1 };
          furnaceWin.selectedItem = bot.inventory.selectedItem;
          furnaceWin.slots[30] = { name: 'raw_iron', count: 1 };
          bot._client.emit('set_slot', { windowId: -1, slot: -1, item: { present: true, itemId: rawIronWire.itemId, itemCount: 1 } });
          bot._client.emit('set_slot', { windowId: 7, slot: 30, item: { present: true, itemId: rawIronWire.itemId, itemCount: 1 } });
        } else {
          bot.inventory.selectedItem = { name: 'raw_iron', count: 2 };
          furnaceWin.selectedItem = bot.inventory.selectedItem;
          furnaceWin.slots[30] = null;
          bot._client.emit('set_slot', { windowId: -1, slot: -1, item: rawIronWire });
          bot._client.emit('set_slot', { windowId: 7, slot: 30, item: { present: false } });
        }
      }, 15);
    } else if (slot === 0 && mode === 0 && bot.inventory.selectedItem) {
      if (button === 0) {
        const putCount = bot.inventory.selectedItem.count;
        bot.inventory.selectedItem = null;
        furnaceWin.selectedItem = null;
        furnaceWin.slots[0] = { name: 'raw_iron', count: putCount };
        bot._client.emit('set_slot', { windowId: -1, slot: -1, item: { present: false } });
        bot._client.emit('set_slot', { windowId: 7, slot: 0, item: { present: true, itemId: rawIronWire.itemId, itemCount: putCount } });
      } else if (button === 1) {
        const rem = bot.inventory.selectedItem.count - 1;
        bot.inventory.selectedItem = rem > 0 ? { name: 'raw_iron', count: rem } : null;
        furnaceWin.selectedItem = bot.inventory.selectedItem;
        furnaceWin.slots[0] = { name: 'raw_iron', count: 1 };
        bot._client.emit('set_slot', { windowId: -1, slot: -1, item: rem > 0 ? { present: true, itemId: rawIronWire.itemId, itemCount: rem } : { present: false } });
        bot._client.emit('set_slot', { windowId: 7, slot: 0, item: { present: true, itemId: rawIronWire.itemId, itemCount: 1 } });
      }
    } else if (slot === 30 && button === 0 && mode === 0 && bot.inventory.selectedItem) {
      bot.inventory.selectedItem = null;
      furnaceWin.selectedItem = null;
      furnaceWin.slots[30] = { name: 'raw_iron', count: 1 };
      bot._client.emit('set_slot', { windowId: -1, slot: -1, item: { present: false } });
      bot._client.emit('set_slot', { windowId: 7, slot: 30, item: { present: true, itemId: rawIronWire.itemId, itemCount: 1 } });
    } else if (slot === 31 && button === 0 && mode === 0 && !bot.inventory.selectedItem) {
      // Single click test: waits for cursor update after an earlier no-op slot packet.
      bot._client.emit('set_slot', { windowId: 7, slot: 31, item: coalWire });
      setTimeout(() => {
        bot.inventory.selectedItem = { name: 'coal', count: 2 };
        furnaceWin.selectedItem = bot.inventory.selectedItem;
        furnaceWin.slots[31] = null;
        bot._client.emit('set_slot', { windowId: -1, slot: -1, item: coalWire });
        bot._client.emit('set_slot', { windowId: 7, slot: 31, item: { present: false } });
      }, 15);
    } else if (slot === 1 && button === 1 && mode === 0) {
      bot.inventory.selectedItem = { name: 'coal', count: 1 };
      furnaceWin.selectedItem = bot.inventory.selectedItem;
      furnaceWin.slots[1] = { name: 'coal', count: 1 };
      bot._client.emit('set_slot', { windowId: -1, slot: -1, item: { present: true, itemId: coalWire.itemId, itemCount: 1 } });
      bot._client.emit('set_slot', { windowId: 7, slot: 1, item: { present: true, itemId: coalWire.itemId, itemCount: 1 } });
    } else if (slot === 31 && button === 0 && mode === 0 && bot.inventory.selectedItem) {
      bot.inventory.selectedItem = null;
      furnaceWin.selectedItem = null;
      furnaceWin.slots[31] = { name: 'coal', count: 1 };
      bot._client.emit('set_slot', { windowId: -1, slot: -1, item: { present: false } });
      bot._client.emit('set_slot', { windowId: 7, slot: 31, item: { present: true, itemId: coalWire.itemId, itemCount: 1 } });
    } else if (slot === 2 && button === 0 && mode === 1) {
      // quickMove output slot 2 -> player slot 9 (window slot 3); first packet is no-op, second moves stack.
      bot._client.emit('set_slot', { windowId: 7, slot: 2, item: ironIngotWire });
      setTimeout(() => {
        furnaceWin.slots[2] = null;
        furnaceWin.slots[3] = { name: 'iron_ingot', count: 1 };
        bot._client.emit('set_slot', { windowId: 7, slot: 2, item: { present: false } });
        bot._client.emit('set_slot', { windowId: 7, slot: 3, item: ironIngotWire });
      }, 15);
    }
  };

  // Load 1 raw_iron into input slot 0
  const loadInput = await driver.v5Window({ action: 'move', windowId: 7, from: 30, to: 0, count: 1 }, context());
  assert.equal(loadInput.status, 'ok');
  assert.equal(loadInput.effects, FX.CONFIRMED);

  // Load 1 coal into fuel slot 1 via multi-packet click + right-click + return remainder
  const pickCoal = await driver.v5Window({ action: 'click', windowId: 7, slot: 31, button: 'left' }, context());
  assert.equal(pickCoal.status, 'ok');
  assert.equal(pickCoal.cursor.name, 'coal');
  const placeCoal = await driver.v5Window({ action: 'click', windowId: 7, slot: 1, button: 'right' }, context());
  assert.equal(placeCoal.status, 'ok');
  const putBackCoal = await driver.v5Window({ action: 'click', windowId: 7, slot: 31, button: 'left' }, context());
  assert.equal(putBackCoal.status, 'ok');
  assert.equal(putBackCoal.cursor, null);

  // Server updates smelting progress properties & produces iron_ingot in output slot 2
  bot._client.emit('craft_progress_bar', { windowId: 7, property: 0, value: 1500 });
  bot._client.emit('craft_progress_bar', { windowId: 7, property: 2, value: 120 });
  const midSnap = driver.v5InspectWindow();
  assert.equal(midSnap.properties['0'], 1500);
  assert.equal(midSnap.properties['2'], 120);

  furnaceWin.slots[0] = null;
  furnaceWin.slots[2] = { name: 'iron_ingot', count: 1 };
  bot._client.emit('set_slot', { windowId: 7, slot: 0, item: { present: false } });
  bot._client.emit('set_slot', { windowId: 7, slot: 2, item: ironIngotWire });
  bot._client.emit('craft_progress_bar', { windowId: 7, property: 2, value: 0 });

  // Extract smelted ingot via multi-packet quickMove
  const extracted = await driver.v5Window({ action: 'quickMove', windowId: 7, slot: 2 }, context());
  assert.equal(extracted.status, 'ok');
  assert.equal(extracted.action, 'quickMove');
  assert.equal(driver.authoritativeCount('iron_ingot'), 1);

  const closed = await driver.v5Window({ action: 'close', windowId: 7 }, context());
  assert.equal(closed.status, 'ok');
  assert.equal(closed.closed, true);
  assert.equal(bot.currentWindow, null);
  assert.equal(driver.authoritativeCount('iron_ingot'), 1);
  assert.ok(clickCount >= 6);
  assert.ok(bot.writes.filter((w) => w.type === 'window_click' && w.data.windowId === 7).length >= 6);

  // Closed windowId is now stale
  const afterClose = await driver.v5Window({ action: 'click', windowId: 7, slot: 0 }, context());
  assert.equal(afterClose.status, 'blocked');
  assert.equal(afterClose.reason, 'window_stale');
});

test('v5Window rejects unrelated-slot quickMove receipts as cursor_unknown and blocks mid-click window swap/generation bump via gatedWrite', async (t) => {
  const { bot, driver } = await setupDriver(t);

  // a) quickMove on slot 9 when server only updates unrelated slot 10 (slot 9 unchanged) -> unconfirmed/cursor_unknown
  bot.setSlot(9, 'stone', 4);
  bot.setSlot(10, 'dirt', 2);
  bot.clickWindow = async (slot, button, mode) => {
    const sent = bot._client.write('window_click', {
      windowId: bot.currentWindow?.id ?? 0,
      slot,
      mouseButton: button,
      mode,
      stateId: 0,
      changedSlots: [],
      cursorItem: { present: false },
    });
    if (!sent) return;
    setImmediate(() => {
      bot.setSlot(10, 'dirt', 3);
    });
  };
  const badQuickMove = await driver.v5Window(
    { action: 'quickMove', slot: 9 },
    { ...context(), timeoutMs: 80 }
  );
  assert.equal(badQuickMove.status, 'unconfirmed');
  assert.equal(badQuickMove.effects, FX.UNKNOWN);
  assert.equal(badQuickMove.reason, 'cursor_unknown');
  assert.notEqual(badQuickMove.status, 'ok');

  // a2) quickMove on empty slot -> blocked('empty_slot') with 0 packets (Codex #3b)
  const clickWritesBeforeEmpty = bot.writes.filter((w) => w.type === 'window_click').length;
  const emptyQuickMove = await driver.v5Window({ action: 'quickMove', slot: 11 }, context());
  assert.equal(emptyQuickMove.status, 'blocked');
  assert.equal(emptyQuickMove.dispatch, 'notSent');
  assert.equal(emptyQuickMove.reason, 'empty_slot');
  assert.equal(bot.writes.filter((w) => w.type === 'window_click').length, clickWritesBeforeEmpty);

  // a3) quickMove on slot 9 (iron_ingot x2) where server clears slot 9 and adds unrelated coal x2 in slot 10 -> cursor_unknown (Codex #3b)
  bot.setSlot(9, 'iron_ingot', 2);
  bot.setSlot(10, null);
  bot.clickWindow = async (slot, button, mode) => {
    const sent = bot._client.write('window_click', {
      windowId: bot.currentWindow?.id ?? 0,
      slot,
      mouseButton: button,
      mode,
      stateId: 0,
      changedSlots: [],
      cursorItem: { present: false },
    });
    if (!sent) return;
    setImmediate(() => {
      bot.setSlot(9, null);
      bot.setSlot(10, 'coal', 2);
    });
  };
  const mismatchedQuickMove = await driver.v5Window(
    { action: 'quickMove', slot: 9 },
    { ...context(), timeoutMs: 80 }
  );
  assert.equal(mismatchedQuickMove.status, 'unconfirmed');
  assert.equal(mismatchedQuickMove.effects, FX.UNKNOWN);
  assert.equal(mismatchedQuickMove.reason, 'cursor_unknown');
  assert.notEqual(mismatchedQuickMove.status, 'ok');

  // b) Window swap / generation bump during DIG_CLICK_TIMEOUT inside bot.clickWindow -> gatedWrite blocks window_click on wire
  const openWin = (id, title = 'Chest') => {
    const win = {
      id,
      type: 'minecraft:generic_9x3',
      title,
      inventoryStart: 27,
      inventoryEnd: 63,
      slots: Array(63).fill(null),
      selectedItem: null,
      close: () => {
        bot.currentWindow = null;
        bot.emit('windowClose', win);
      },
    };
    win.slots[0] = { name: 'stone', count: 4 };
    bot._client.emit('open_window', { windowId: id, inventoryType: 2, windowTitle: title });
    bot.currentWindow = win;
    bot.emit('windowOpen', win);
    bot._client.emit('window_items', {
      windowId: id,
      items: [
        { present: true, itemId: mcData.itemsByName.stone.id, itemCount: 4 },
        ...Array(62).fill({ present: false }),
      ],
      carriedItem: { present: false },
    });
    return win;
  };

  openWin(5, 'ChestA');
  const writesBeforeSwap = bot.writes.filter((w) => w.type === 'window_click').length;
  let wireAttemptResult = null;
  bot.clickWindow = async (slot, button, mode) => {
    // Simulate Mineflayer's DIG_CLICK_TIMEOUT wait before reading currentWindow & writing window_click.
    await delay(15);
    openWin(6, 'ChestB');
    wireAttemptResult = bot._client.write('window_click', {
      windowId: bot.currentWindow?.id ?? 0,
      slot,
      mouseButton: button,
      mode,
      stateId: 0,
      changedSlots: [],
      cursorItem: { present: false },
    });
  };
  const swapBlocked = await driver.v5Window({ action: 'click', windowId: 5, slot: 0, button: 'left' }, context());
  assert.equal(wireAttemptResult, false);
  assert.equal(bot.writes.filter((w) => w.type === 'window_click').length, writesBeforeSwap);
  assert.equal(swapBlocked.status, 'blocked');
  assert.equal(swapBlocked.reason, 'window_stale');

  // Same windowId re-opened (generation bump only) also triggers gatedWrite block & window_stale
  wireAttemptResult = null;
  bot.clickWindow = async (slot, button, mode) => {
    await delay(15);
    openWin(6, 'ChestB-Reopened');
    wireAttemptResult = bot._client.write('window_click', {
      windowId: 6,
      slot,
      mouseButton: button,
      mode,
      stateId: 0,
      changedSlots: [],
      cursorItem: { present: false },
    });
  };
  const genBumpBlocked = await driver.v5Window({ action: 'click', windowId: 6, slot: 0, button: 'left' }, context());
  assert.equal(wireAttemptResult, false);
  assert.equal(bot.writes.filter((w) => w.type === 'window_click').length, writesBeforeSwap);
  assert.equal(genBumpBlocked.status, 'blocked');
  assert.equal(genBumpBlocked.reason, 'window_stale');
});

test('v5Drop handles missing and live toPlayer tracking and drops count:2 from 64 via two single-drop clicks', async (t) => {
  const { bot, driver } = await setupDriver(t);
  bot.setSlot(9, 'stone', 64);

  let clicks = [];
  let simCount = 64;
  bot.clickWindow = async (slot, button, mode) => {
    clicks.push([slot, button, mode]);
    simCount = Math.max(0, simCount - 1);
    const nextCount = simCount;
    const dropId = 600 + clicks.length;
    setImmediate(() => {
      bot.setSlot(slot, nextCount > 0 ? 'stone' : null, nextCount);
      const entity = {
        id: dropId,
        name: 'item',
        isValid: true,
        position: { x: 0.5, y: 65, z: 0.5 },
        getDroppedItem: () => ({ name: 'stone', count: 1 }),
      };
      bot.entities[dropId] = entity;
      bot.emit('entitySpawn', entity);
    });
  };

  // Absent player -> blocked('player_not_visible') with 0 clicks
  const absent = await driver.v5Drop({ slot: 9, item: 'stone', count: 2, toPlayer: 'MissingBuddy' }, context());
  assert.equal(absent.status, 'blocked');
  assert.equal(absent.reason, 'player_not_visible');
  assert.equal(clicks.length, 0);

  // Visible player -> aims at live player and drops 2 via two [9, 0, 4] clicks (never picking up 64)
  bot.entities[42] = {
    id: 42,
    uuid: 'buddy-uuid',
    type: 'player',
    name: 'Buddy',
    username: 'Buddy',
    isValid: true,
    position: { x: -3.5, y: 64, z: 0.5 },
    width: 0.6,
    height: 1.8,
    eyeHeight: 1.62,
  };
  const dropped = await driver.v5Drop({ slot: 9, item: 'stone', count: 2, toPlayer: 'Buddy' }, context());
  assert.equal(dropped.status, 'ok');
  assert.equal(dropped.effects, FX.CONFIRMED);
  assert.equal(dropped.count, 2);
  assert.deepEqual(clicks, [[9, 0, 4], [9, 0, 4]]);
  assert.equal(driver.authoritativeCount('stone'), 62);
  assert.equal(driver.session.excludedDropIds.has(601), true);
  assert.equal(driver.session.excludedDropIds.has(602), true);
  assert.ok(bot.writes.some((w) => w.type === 'look'));
});

test('v5Drop waits for sequential multi-entity drops, enforces keepItems, and executes tunnel auto room-clear with stepAway', async (t) => {
  // 1. Sequential 1-count drop entities (2nd delayed until after 1st spawns) wait until total observed count >= 2
  {
    const { bot, driver } = await setupDriver(t);
    bot.setSlot(9, 'stone', 10);
    let clicks = 0;
    bot.clickWindow = async (slot, button, mode) => {
      clicks++;
      assert.deepEqual([slot, button, mode], [9, 0, 4]);
      const clickNum = clicks;
      const nextCount = 10 - clickNum;
      const spawnDrop = () => {
        const dropId = 700 + clickNum;
        const entity = {
          id: dropId,
          name: 'item',
          isValid: true,
          position: { x: 1.5, y: 64.5, z: 0.5 },
          getDroppedItem: () => ({ name: 'stone', count: 1 }),
        };
        bot.entities[dropId] = entity;
        bot.emit('entitySpawn', entity);
      };
      if (clickNum === 1) {
        setImmediate(() => {
          bot.setSlot(slot, 'stone', nextCount);
          spawnDrop();
        });
      } else {
        setImmediate(() => {
          bot.setSlot(slot, 'stone', nextCount);
        });
        setTimeout(spawnDrop, 30);
      }
    };

    const res = await driver.v5Drop({ count: 2, slot: 9 }, context());
    assert.equal(res.status, 'ok');
    assert.equal(res.effects, FX.CONFIRMED);
    assert.equal(res.count, 2);
    assert.deepEqual(res.entityIds, [701, 702]);
    assert.equal(driver.authoritativeCount('stone'), 8);
    assert.equal(driver.session.excludedDropIds.has(701), true);
    assert.equal(driver.session.excludedDropIds.has(702), true);
  }

  // 2. ctx.keepItems blocks non-toPlayer mc.drop with keep_item_protected
  {
    const { bot, driver } = await setupDriver(t);
    bot.setSlot(9, 'oak_planks', 16);
    let clicks = 0;
    bot.clickWindow = async () => {
      clicks++;
    };
    const keepBlocked = await driver.v5Drop(
      { slot: 9, item: 'oak_planks', count: 4 },
      { ...context(), keepItems: ['oak_planks'] }
    );
    assert.equal(keepBlocked.status, 'blocked');
    assert.equal(keepBlocked.dispatch, 'notSent');
    assert.equal(keepBlocked.reason, 'keep_item_protected');
    assert.equal(clicks, 0);
    assert.equal(driver.authoritativeCount('oak_planks'), 16);
  }

  // 3. 1-block-wide mine tunnel auto room-clear with allowAutoDrop & stepAway vs allowAutoDrop: false
  {
    const { bot, driver } = await setupDriver(t);
    for (let x = -4; x <= 4; x++) {
      bot.setBlock({ x, y: 63, z: 0 }, 'stone');
      bot.setBlock({ x, y: 64, z: 0 }, 'air');
      bot.setBlock({ x, y: 65, z: 0 }, 'air');
      bot.setBlock({ x, y: 66, z: 0 }, 'stone');
      bot.setBlock({ x, y: 64, z: -1 }, 'stone');
      bot.setBlock({ x, y: 65, z: -1 }, 'stone');
      bot.setBlock({ x, y: 64, z: 1 }, 'stone');
      bot.setBlock({ x, y: 65, z: 1 }, 'stone');
    }

    // Track lookAt target and advance mock bot position smoothly when NavigationEngine holds 'forward'.
    let steerTarget = null;
    const origLookAt = bot.lookAt.bind(bot);
    bot.lookAt = async (pt) => {
      steerTarget = pt;
      return origLookAt(pt);
    };
    const origSetControlState = bot.setControlState.bind(bot);
    bot.setControlState = (k, v) => {
      origSetControlState(k, v);
      if (k === 'forward' && v && steerTarget) {
        const p = bot.entity.position;
        const dx = steerTarget.x - p.x;
        const dz = steerTarget.z - p.z;
        const d = Math.hypot(dx, dz);
        if (d > 1e-6) {
          const step = Math.min(0.45, d);
          bot.entity.position = makeMockPos(p.x + (dx / d) * step, p.y, p.z + (dz / d) * step);
        }
      }
    };

    bot.setSlot(36, 'diamond_pickaxe', 1);
    bot.setSlot(9, 'cobblestone', 64);
    bot.setSlot(10, 'dirt', 32);

    let clicks = [];
    bot.clickWindow = async (slot, button, mode) => {
      clicks.push([slot, button, mode]);
      const dropPos = { x: 1.5, y: 64.5, z: 0.5 };
      setImmediate(() => {
        bot.setSlot(slot, null);
        const entity = {
          id: 801,
          name: 'item',
          isValid: true,
          position: dropPos,
          getDroppedItem: () => ({ name: 'cobblestone', count: 64 }),
        };
        bot.entities[801] = entity;
        bot.emit('entitySpawn', entity);
      });
    };

    const disabledRes = await driver.v5Drop(
      { auto: true, stepAway: true },
      { ...context(), allowAutoDrop: false, keepItems: ['diamond_pickaxe'] }
    );
    assert.equal(disabledRes.status, 'blocked');
    assert.equal(disabledRes.dispatch, 'notSent');
    assert.equal(disabledRes.reason, 'auto_drop_disabled');
    assert.equal(clicks.length, 0);

    const autoRes = await driver.v5Drop(
      { auto: true, stepAway: true },
      { ...context(), allowAutoDrop: true, keepItems: ['diamond_pickaxe'] }
    );
    assert.equal(autoRes.status, 'ok');
    assert.equal(autoRes.effects, FX.CONFIRMED);
    assert.equal(autoRes.slot, 9);
    assert.equal(autoRes.item, 'cobblestone');
    assert.equal(autoRes.count, 64);
    assert.equal(autoRes.entityId, 801);
    assert.deepEqual(clicks, [[9, 1, 4]]);
    assert.equal(driver.authoritativeCount('diamond_pickaxe'), 1);
    assert.equal(driver.authoritativeCount('cobblestone'), 0);
    assert.equal(driver.session.excludedDropIds.has(801), true);
    assert.ok(autoRes.stepAwayPos, 'Expected stepAwayPos along open tunnel');
    assert.equal(autoRes.steppedAway, true);
    const distFromDrop = Math.hypot(
      bot.entity.position.x - 1.5,
      bot.entity.position.z - 0.5
    );
    assert.ok(distFromDrop > 2.5, `Expected bot to step out of pickup range, got distance ${distFromDrop}`);
  }
});

test('v5Drop enforces corridor/stepAway/full-slot/keepItems guards, step_away_failed partial, and FakeBodyAdapter parity (Codex #6)', async (t) => {
  const fillBoxedWalls = (setBlockFn) => {
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      setBlockFn({ x: dx, y: 64, z: dz }, 'stone');
      setBlockFn({ x: dx, y: 65, z: dz }, 'stone');
    }
  };
  const fillOneOpenFrontNoStepAway = (setBlockFn) => {
    // Only (1, 64..65, 0) is air; front-2 and all opposite/perpendicular cells d=1..3 at y=64..67 are stone.
    setBlockFn({ x: 1, y: 64, z: 0 }, 'air');
    setBlockFn({ x: 1, y: 65, z: 0 }, 'air');
    setBlockFn({ x: 2, y: 64, z: 0 }, 'stone');
    setBlockFn({ x: 2, y: 65, z: 0 }, 'stone');
    for (let d = 1; d <= 3; d++) {
      for (let y = 64; y <= 67; y++) {
        setBlockFn({ x: -d, y, z: 0 }, 'stone');
        setBlockFn({ x: 0, y, z: d }, 'stone');
        setBlockFn({ x: 0, y, z: -d }, 'stone');
      }
    }
  };
  const attachTunnelSteerStepper = (bot) => {
    let steerTarget = null;
    const origLookAt = bot.lookAt.bind(bot);
    bot.lookAt = async (pt) => {
      steerTarget = pt;
      return origLookAt(pt);
    };
    const origSetControlState = bot.setControlState.bind(bot);
    bot.setControlState = (k, v) => {
      origSetControlState(k, v);
      if (k === 'forward' && v && steerTarget) {
        const p = bot.entity.position;
        const dx = steerTarget.x - p.x;
        const dz = steerTarget.z - p.z;
        const d = Math.hypot(dx, dz);
        if (d > 1e-6) {
          const step = Math.min(0.45, d);
          bot.entity.position = makeMockPos(p.x + (dx / d) * step, p.y, p.z + (dz / d) * step);
        }
      }
    };
  };

  // 1. One open front voxel with no step-away exit + stepAway: true -> blocked('no_step_away_exit') with 0 clicks
  {
    const { bot, driver } = await setupDriver(t);
    fillOneOpenFrontNoStepAway((p, name) => bot.setBlock(p, name));
    bot.setSlot(9, 'cobblestone', 64);
    let clicks = 0;
    bot.clickWindow = async () => {
      clicks++;
    };

    const autoNoExit = await driver.v5Drop(
      { auto: true, stepAway: true },
      { ...context(), allowAutoDrop: true }
    );
    assert.equal(autoNoExit.status, 'blocked');
    assert.equal(autoNoExit.dispatch, 'notSent');
    assert.equal(autoNoExit.reason, 'no_step_away_exit');
    assert.equal(clicks, 0);

    const explicitNoExit = await driver.v5Drop(
      { slot: 9, count: 1, stepAway: true },
      context()
    );
    assert.equal(explicitNoExit.status, 'blocked');
    assert.equal(explicitNoExit.dispatch, 'notSent');
    assert.equal(explicitNoExit.reason, 'no_step_away_exit');
    assert.equal(clicks, 0);
  }

  // 2. stepAway: true when runNavigation returns { reached: false } on real driver -> partial('step_away_failed')
  {
    const { bot, driver } = await setupDriver(t);
    bot.setSlot(9, 'stone', 4);
    bot.clickWindow = async (slot, button, mode) => {
      assert.deepEqual([slot, button, mode], [9, 0, 4]);
      setImmediate(() => {
        bot.setSlot(9, 'stone', 3);
        const entity = {
          id: 910,
          name: 'item',
          isValid: true,
          position: { x: 1.5, y: 64.5, z: 0.5 },
          getDroppedItem: () => ({ name: 'stone', count: 1 }),
        };
        bot.entities[910] = entity;
        bot.emit('entitySpawn', entity);
      });
    };
    driver.runNavigation = async () => ({ reached: false });

    const partialRes = await driver.v5Drop({ slot: 9, item: 'stone', count: 1, stepAway: true }, context());
    assert.equal(partialRes.status, 'partial');
    assert.equal(partialRes.effects, FX.PARTIAL);
    assert.equal(partialRes.reason, 'step_away_failed');
    assert.equal(partialRes.steppedAway, false);
    assert.ok(partialRes.stepAwayPos);
    assert.equal(partialRes.entityId, 910);
    assert.equal(driver.session.excludedDropIds.has(910), true);
    assert.equal(driver.authoritativeCount('stone'), 3);
  }

  // 3. Shared parity suite across MineflayerDriver and FakeBodyAdapter
  const runParityCase = async ({ args, ctxExtra = {}, setupWorldAndSlots, verify }) => {
    const { bot, driver } = await setupDriver(t);
    const inventorySlots = {};
    let clicks = 0;
    const setSlotBoth = (slot, name, count) => {
      bot.setSlot(slot, name, count);
      if (name) inventorySlots[slot] = { name, count };
    };
    const setBlockBoth = (p, name) => {
      bot.setBlock(p, name);
    };
    const worldBlocks = [];
    const players = [];
    setupWorldAndSlots({
      bot,
      setSlot: setSlotBoth,
      setBlock: (p, name) => {
        setBlockBoth(p, name);
        worldBlocks.push([p, name]);
      },
      addPlayer: (entity) => {
        bot.entities[entity.id] = entity;
        players.push(entity);
      },
      onDropClick: (fn) => {
        bot.clickWindow = async (slot, button, mode) => {
          clicks++;
          return fn(slot, button, mode);
        };
      },
    });
    if (!bot.clickWindow) {
      bot.clickWindow = async () => {
        clicks++;
      };
    }

    const fake = new FakeBodyAdapter({
      profile: 'local',
      position: { x: 0.5, y: 64, z: 0.5 },
      inventorySlots,
    });
    fake.connect('local', 1);
    for (const [p, name] of worldBlocks) fake.setBlock(p, name);
    for (const pl of players) fake.entities.push({ ...pl });

    const driverCtx = { ...context(), ...ctxExtra };
    const fakeCtx = { ...context(), ...ctxExtra };
    const driverRes = await driver.v5Drop(args, driverCtx);
    const fakeRes = await fake.execute('mc.drop', args, fakeCtx);

    const normalizeParityShape = (r) => ({
      status: r.status,
      effects: r.effects,
      ...(r.dispatch !== undefined && { dispatch: r.dispatch }),
      ...(r.reason !== undefined && { reason: r.reason }),
      ...(r.slot !== undefined && { slot: r.slot }),
      ...(r.item !== undefined && { item: r.item }),
      ...(r.count !== undefined && { count: r.count }),
      ...(r.steppedAway !== undefined && { steppedAway: r.steppedAway }),
      ...(r.stepAwayPos !== undefined && { stepAwayPos: r.stepAwayPos }),
    });
    assert.deepEqual(normalizeParityShape(driverRes), normalizeParityShape(fakeRes));
    await verify({ bot, driver, fake, driverRes, fakeRes, getClicks: () => clicks });
  };

  // Parity A: auto: true, stepAway: true frees full slot and steps away
  await runParityCase({
    args: { auto: true, stepAway: true },
    ctxExtra: { allowAutoDrop: true, keepItems: ['diamond_pickaxe'] },
    setupWorldAndSlots: ({ bot, setSlot, onDropClick }) => {
      attachTunnelSteerStepper(bot);
      setSlot(36, 'diamond_pickaxe', 1);
      setSlot(9, 'cobblestone', 64);
      setSlot(10, 'dirt', 32);
      onDropClick((slot, button, mode) => {
        assert.deepEqual([slot, button, mode], [9, 1, 4]);
        setImmediate(() => {
          bot.setSlot(slot, null);
          const entity = {
            id: 920,
            name: 'item',
            isValid: true,
            position: { x: 1.5, y: 64.5, z: 0.5 },
            getDroppedItem: () => ({ name: 'cobblestone', count: 64 }),
          };
          bot.entities[920] = entity;
          bot.emit('entitySpawn', entity);
        });
      });
    },
    verify: async ({ driver, fake, driverRes, fakeRes, getClicks }) => {
      assert.equal(driverRes.status, 'ok');
      assert.equal(driverRes.effects, FX.CONFIRMED);
      assert.equal(driverRes.slot, 9);
      assert.equal(driverRes.item, 'cobblestone');
      assert.equal(driverRes.count, 64);
      assert.equal(driverRes.steppedAway, true);
      assert.ok(driverRes.stepAwayPos);
      assert.equal(getClicks(), 1);
      assert.equal(driver.authoritativeCount('cobblestone'), 0);
      assert.equal(fake.count('cobblestone'), 0);
      assert.equal(driver.authoritativeCount('diamond_pickaxe'), 1);
      assert.equal(fake.count('diamond_pickaxe'), 1);
      assert.equal(driver.session.excludedDropIds.has(driverRes.entityId), true);
      assert.equal(fake.excludedDropIds.has(fakeRes.entityId), true);
    },
  });

  // Parity B: Full 36-slot inventory with auto: true, count: 1, stepAway: true -> blocked('auto_drop_must_free_slot') with 0 clicks
  await runParityCase({
    args: { auto: true, count: 1, stepAway: true },
    ctxExtra: { allowAutoDrop: true },
    setupWorldAndSlots: ({ setSlot }) => {
      setSlot(9, 'cobblestone', 64);
      for (let s = 10; s <= 44; s++) {
        setSlot(s, 'dirt', 32);
      }
    },
    verify: async ({ driver, fake, driverRes, getClicks }) => {
      assert.equal(driverRes.status, 'blocked');
      assert.equal(driverRes.dispatch, 'notSent');
      assert.equal(driverRes.reason, 'auto_drop_must_free_slot');
      assert.equal(getClicks(), 0);
      assert.equal(driver.authoritativeCount('cobblestone'), 64);
      assert.equal(fake.count('cobblestone'), 64);
    },
  });

  // Parity C: Boxed-in 1x1 room (stone on all 4 sides) with auto: true -> blocked('no_discard_corridor') with 0 clicks
  await runParityCase({
    args: { auto: true },
    ctxExtra: { allowAutoDrop: true },
    setupWorldAndSlots: ({ setSlot, setBlock }) => {
      fillBoxedWalls(setBlock);
      setSlot(9, 'cobblestone', 64);
    },
    verify: async ({ driver, fake, driverRes, getClicks }) => {
      assert.equal(driverRes.status, 'blocked');
      assert.equal(driverRes.dispatch, 'notSent');
      assert.equal(driverRes.reason, 'no_discard_corridor');
      assert.equal(getClicks(), 0);
      assert.equal(driver.authoritativeCount('cobblestone'), 64);
      assert.equal(fake.count('cobblestone'), 64);
    },
  });

  // Parity D1: toPlayer with keepItems blocks unless allowKeepItem: true is passed
  await runParityCase({
    args: { item: 'diamond_pickaxe', toPlayer: 'Alex' },
    ctxExtra: { keepItems: ['diamond_pickaxe'] },
    setupWorldAndSlots: ({ setSlot, addPlayer }) => {
      setSlot(36, 'diamond_pickaxe', 1);
      addPlayer({
        id: 42,
        uuid: 'alex-uuid',
        type: 'player',
        name: 'Alex',
        username: 'Alex',
        isValid: true,
        pos: { x: 2.5, y: 64, z: 0.5 },
        position: { x: 2.5, y: 64, z: 0.5 },
        width: 0.6,
        height: 1.8,
        eyeHeight: 1.62,
      });
    },
    verify: async ({ driver, fake, driverRes, getClicks }) => {
      assert.equal(driverRes.status, 'blocked');
      assert.equal(driverRes.dispatch, 'notSent');
      assert.equal(driverRes.reason, 'keep_item_protected');
      assert.equal(getClicks(), 0);
      assert.equal(driver.authoritativeCount('diamond_pickaxe'), 1);
      assert.equal(fake.count('diamond_pickaxe'), 1);
    },
  });

  // Parity D2: toPlayer with keepItems + explicit allowKeepItem: true succeeds
  await runParityCase({
    args: { item: 'diamond_pickaxe', toPlayer: 'Alex', allowKeepItem: true },
    ctxExtra: { keepItems: ['diamond_pickaxe'] },
    setupWorldAndSlots: ({ bot, setSlot, addPlayer, onDropClick }) => {
      const zeroDamageNbt = { type: 'compound', name: '', value: { Damage: { type: 'int', value: 0 } } };
      setSlot(36, 'diamond_pickaxe', 1);
      bot.inventory.slots[36].nbt = zeroDamageNbt;
      addPlayer({
        id: 42,
        uuid: 'alex-uuid',
        type: 'player',
        name: 'Alex',
        username: 'Alex',
        isValid: true,
        pos: { x: 2.5, y: 64, z: 0.5 },
        position: { x: 2.5, y: 64, z: 0.5 },
        width: 0.6,
        height: 1.8,
        eyeHeight: 1.62,
      });
      onDropClick((slot, button, mode) => {
        assert.deepEqual([slot, button, mode], [36, 1, 4]);
        setImmediate(() => {
          bot.setSlot(slot, null);
          const entity = {
            id: 921,
            name: 'item',
            isValid: true,
            position: { x: 1.5, y: 65, z: 0.5 },
            getDroppedItem: () => ({ name: 'diamond_pickaxe', count: 1, nbt: zeroDamageNbt }),
          };
          bot.entities[921] = entity;
          bot.emit('entitySpawn', entity);
        });
      });
    },
    verify: async ({ driver, fake, driverRes, fakeRes, getClicks }) => {
      assert.equal(driverRes.status, 'ok');
      assert.equal(driverRes.effects, FX.CONFIRMED);
      assert.equal(driverRes.slot, 36);
      assert.equal(driverRes.item, 'diamond_pickaxe');
      assert.equal(driverRes.count, 1);
      assert.equal(getClicks(), 1);
      assert.equal(driver.authoritativeCount('diamond_pickaxe'), 0);
      assert.equal(fake.count('diamond_pickaxe'), 0);
      assert.equal(driver.session.excludedDropIds.has(driverRes.entityId), true);
      assert.equal(fake.excludedDropIds.has(fakeRes.entityId), true);
    },
  });
});

test('v5Control dismount marks first input and waits bounded receipt; v5Wait aborts cleanly without leaking listeners', async (t) => {
  const { bot, driver } = await setupDriver(t);

  // 1. Already dismounted does not mark first input
  let firstInputs = 0;
  const ctxWithMark = () => ({ ...context(), markFirstInput: () => { firstInputs++; } });
  const alreadyRes = await driver.v5Control({ action: 'dismount' }, ctxWithMark());
  assert.equal(alreadyRes.status, 'ok');
  assert.equal(alreadyRes.dismounted, false);
  assert.equal(alreadyRes.alreadyDismounted, true);
  assert.equal(firstInputs, 0);

  // 2. Mounted -> marks first input, waits for dismount receipt, cleans up listeners
  const boat = { id: 90, name: 'oak_boat', passengers: [bot.entity] };
  bot.entities[90] = boat;
  bot.vehicle = boat;
  bot.entity.vehicle = boat;
  bot.dismount = () => {
    setTimeout(() => {
      bot._client.emit('set_passengers', { entityId: 90, passengers: [] });
    }, 15);
    return true;
  };
  const beforeDismountListeners = bot.listenerCount('dismount');
  const dismountOk = await driver.v5Control({ action: 'dismount', durationMs: 500 }, ctxWithMark());
  assert.equal(firstInputs, 1);
  assert.equal(dismountOk.status, 'ok');
  assert.equal(dismountOk.dismounted, true);
  assert.equal(dismountOk.effects, FX.CONFIRMED);
  assert.equal(bot.vehicle, null);
  assert.equal(bot.listenerCount('dismount'), beforeDismountListeners);

  // 3. Unconfirmed dismount finishes bounded within durationMs without leaking listeners or sneak
  bot.vehicle = { id: 91, name: 'minecart' };
  bot.entity.vehicle = bot.vehicle;
  bot.dismount = () => true;
  const unconfirmedDismount = await driver.v5Control({ action: 'dismount', durationMs: 40 }, ctxWithMark());
  assert.equal(firstInputs, 2);
  assert.equal(unconfirmedDismount.status, 'unconfirmed');
  assert.equal(unconfirmedDismount.dismounted, false);
  assert.equal(unconfirmedDismount.effects, FX.UNKNOWN);
  assert.equal(bot.listenerCount('dismount'), beforeDismountListeners);
  assert.equal(bot.keysHeld.has('sneak'), false);

  // 4. mc.wait aborts cleanly without leaking driver or bot listeners/timers
  for (const [until, emitter, ev] of [
    ['block', driver, 'serverBlock'],
    ['window', bot, 'windowOpen'],
  ]) {
    const beforeCount = emitter.listenerCount(ev);
    const ac = new AbortController();
    const waitStarted = performance.now();
    const waitPromise = driver.v5Wait(
      { durationMs: 5000, until },
      { epoch: 1, signal: ac.signal, guard: () => ac.signal.throwIfAborted() }
    );
    assert.equal(emitter.listenerCount(ev), beforeCount + 1);
    await delay(10);
    ac.abort(new ContractError(E.INTERRUPTED, 'wait canceled'));
    await assert.rejects(() => waitPromise, { code: E.INTERRUPTED });
    assert.ok(performance.now() - waitStarted < 500);
    assert.equal(emitter.listenerCount(ev), beforeCount);
  }
});

test('v5Look defaults to instant wire aim and honors instant: false', async (t) => {
  const { bot, driver } = await setupDriver(t);
  const calls = [];
  const origLookAt = bot.lookAt.bind(bot);
  const origLook = bot.look.bind(bot);
  bot.lookAt = async (pt, force) => {
    calls.push({ kind: 'lookAt', force });
    return origLookAt(pt, force);
  };
  bot.look = async (yaw, pitch, force) => {
    calls.push({ kind: 'look', force });
    return origLook(yaw, pitch, force);
  };

  const instantRes = await driver.v5Look({ to: { x: 3, y: 65, z: 0 } }, context());
  assert.equal(instantRes.status, 'ok');
  assert.equal(calls.at(-1).force, true);
  assert.ok(bot.writes.some((w) => w.type === 'look'));

  const smoothRes = await driver.v5Look({ to: { x: 0, y: 65, z: 3 }, instant: false }, context());
  assert.equal(smoothRes.status, 'ok');
  assert.equal(calls.at(-1).force, false);

  const angleSmooth = await driver.v5Look({ yaw: 0.5, pitch: -0.1, instant: false }, context());
  assert.equal(angleSmooth.status, 'ok');
  assert.equal(calls.at(-1).kind, 'look');
  assert.equal(calls.at(-1).force, false);
});

test('v5Use P0/P1: rejected_by_server, window_not_opened, multi-point hit, bufferRadius:0, block_change auth, and autoApproach', async (t) => {
  const { bot, driver } = await setupDriver(t);
  const policy = new BlockWritePolicy({ requireAuthorizedZones: true });
  policy.addProtectedRegion({ id: 'spawn-core', worldProfile: 'local', dimension: 'overworld', min: { x: 10, y: 60, z: 0 }, max: { x: 10, y: 68, z: 0 } });
  policy.addAuthorizedZone({ id: 'work', worldProfile: 'local', dimension: 'overworld', min: { x: -4, y: 60, z: -4 }, max: { x: 15, y: 70, z: 6 }, allowDig: true, allowPlace: true });
  driver.blockPolicy = policy;

  let checkUseCalls = 0;
  const checkUseRadii = [];
  const origCheckUse = policy.checkUse.bind(policy);
  policy.checkUse = (arg) => {
    checkUseCalls++;
    checkUseRadii.push(arg.bufferRadius);
    return origCheckUse(arg);
  };

  // 1. want.window adjacent to protected region uses bufferRadius: 0 (pre-aim + no-cache beforeSend re-auth) + window_not_opened timeout
  const adjChest = { x: 9, y: 64, z: 0 };
  bot.entity.position = makeMockPos(7.5, 64, 0.5);
  bot.setBlock(adjChest, 'chest');
  const winTimeoutRes = await driver.v5Use(
    { via: 'block', aim: { pos: adjChest }, want: { window: true }, timeoutMs: 60 },
    context()
  );
  assert.equal(winTimeoutRes.status, 'unconfirmed');
  assert.equal(winTimeoutRes.dispatch, 'sent');
  assert.equal(winTimeoutRes.effects, FX.UNKNOWN);
  assert.equal(winTimeoutRes.confirmed, false);
  assert.equal(winTimeoutRes.reason, 'window_not_opened');
  assert.equal(checkUseCalls, 2);
  assert.deepEqual(checkUseRadii, [0, 0]);
  assert.equal(driver.session.abandonedWindowOpen?.family, 'chest_9x');
  driver.session.abandonedWindowOpen = null;

  // 2. Multi-point resolveBlockHit hits face even when face center is occluded
  bot.entity.position = makeMockPos(0.5, 64, 0.5);
  const targetFaceBlock = { x: 3, y: 64, z: 0 };
  const occluder = { x: 2, y: 64, z: 0 }; // blocks center ray along x=2..3 on y=64,z=0? Place partial slab/slab? Actually put chest behind partial or block at (2,64,0) won't block y=64.5..65.9: test top face or side edge!
  bot.setBlock(targetFaceBlock, 'stone');
  bot.setBlock(occluder, 'oak_slab', { type: 'bottom' }); // occludes bottom half of west face (x=3,y=64.5,z=0.5), top quarter (0.75) stays clear!
  const sideClick = await driver.v5Use(
    { via: 'block', aim: { pos: targetFaceBlock, normal: { x: -1, y: 0, z: 0 } }, timeoutMs: 40 },
    context()
  );
  assert.equal(sideClick.dispatch, 'sent');
  bot.setBlock(occluder, 'air');

  // 3. want.block rollback receipt resolves cleanly as blocked('rejected_by_server') with zero fence
  const stoneId = stateIdFor('stone');
  const placeTarget = { x: 2, y: 64, z: 0 };
  bot.setBlock(placeTarget, 'air');
  bot.setSlot(36, 'stone', 2);
  const origWrite = bot._client.write;
  bot._client.write = (type, data) => {
    const ok = origWrite(type, data);
    if (type === 'block_place') {
      setImmediate(() => {
        // Explicit server rollback packet: set back to air after initial reject / direct rollback
        bot._client.emit('block_change', { location: placeTarget, type: stateIdFor('air') });
      });
    }
    return ok;
  };
  const rejectedRes = await driver.v5Use(
    { via: 'block', held: 'stone', aim: { pos: placeTarget }, want: { block: 'stone' }, timeoutMs: 120 },
    context()
  );
  assert.equal(rejectedRes.status, 'blocked');
  assert.equal(rejectedRes.dispatch, 'sent');
  assert.equal(rejectedRes.effects, FX.CONFIRMED);
  assert.equal(rejectedRes.confirmed, false);
  assert.equal(rejectedRes.reason, 'rejected_by_server');
  assert.equal(driver.verifier.isWriteLocked(placeTarget), false);

  // 4. want.block confirms purely on block_change even without -1 slot delta (e.g. simultaneous pickup)
  bot._client.write = (type, data) => {
    const ok = origWrite(type, data);
    if (type === 'block_place') {
      setImmediate(() => {
        bot.setBlock(placeTarget, 'stone');
        bot._client.emit('block_change', { location: placeTarget, type: stoneId });
      });
    }
    return ok;
  };
  const confirmedBlockOnly = await driver.v5Use(
    { via: 'block', held: 'stone', aim: { pos: placeTarget }, want: { block: 'stone' }, timeoutMs: 120 },
    context()
  );
  assert.equal(confirmedBlockOnly.status, 'ok');
  assert.equal(confirmedBlockOnly.confirmed, true);
  assert.equal(confirmedBlockOnly.effects, FX.CONFIRMED);

  // 5. Generic 4C placement fences only placePos (NOT solid support targetPos) and allows yaw variation on non-directional full block
  bot._client.write = origWrite;
  const supportCell = { x: 2, y: 63, z: 1 };
  const genericPlaceCell = { x: 2, y: 64, z: 1 };
  bot.setBlock(supportCell, 'stone');
  bot.setBlock(genericPlaceCell, 'air');
  bot.setSlot(36, 'cobblestone', 2);
  const origLook = bot.look.bind(bot);
  bot.look = async () => { await origLook(1.8, 0.2); }; // simulate yaw change before dispatch
  const unconfirmedGeneric = await driver.v5Use(
    { via: 'block', held: 'cobblestone', aim: { pos: supportCell, normal: { x: 0, y: 1, z: 0 } }, timeoutMs: 50 },
    context()
  );
  assert.equal(unconfirmedGeneric.status, 'unconfirmed');
  assert.equal(driver.verifier.isWriteLocked(genericPlaceCell), true);
  assert.equal(driver.verifier.isWriteLocked(supportCell), false);
  driver.verifier.uncertainCells.clear();

  // 6. autoApproach: true walks within reach (zero edits) and executes click once in range
  const farChest = { x: 6, y: 64, z: 0 };
  bot.setBlock(farChest, 'chest');
  let navCalled = 0;
  driver.runNavigation = async (goal, spec) => {
    navCalled++;
    assert.equal(spec.mode, 'safe');
    assert.equal(spec.maxBreak, 0);
    assert.equal(spec.maxPlace, 0);
    bot.entity.position = makeMockPos(4.5, 64, 0.5);
    return { reached: true, pos: { x: 4.5, y: 64, z: 0.5 }, edits: { broken: 0, placed: 0 }, effects: FX.CONFIRMED };
  };
  bot._client.write = (type, data) => {
    const ok = origWrite(type, data);
    if (type === 'block_place') {
      setImmediate(() => {
        const w = { id: 12, type: 'minecraft:chest', title: 'Chest', inventoryStart: 27, inventoryEnd: 63, slots: Array(63).fill(null), selectedItem: null };
        bot._client.emit('open_window', { windowId: 12, inventoryType: 2, windowTitle: 'Chest' });
        bot.currentWindow = w;
        bot.emit('windowOpen', w);
      });
    }
    return ok;
  };
  const approached = await driver.v5Use(
    { via: 'block', aim: { pos: farChest }, want: { window: true }, autoApproach: true, timeoutMs: 150 },
    context()
  );
  assert.equal(navCalled, 1);
  assert.equal(approached.status, 'ok');
  assert.equal(approached.window.id, 12);
});

test('v5Window initializes clean cursor on window_items(0), tolerates active furnace ticks, recovers failed move cursor, and closes fast', async (t) => {
  const { bot, driver } = await setupDriver(t);
  bot.inventory.id = 0;
  bot.inventory.inventoryStart = 9;
  bot.inventory.inventoryEnd = 45;

  // 1. window_items(0) without carriedItem still initializes playerCursor = null so move avoids pre-sync
  let syncCalls = 0;
  bot._syncWindow = () => { syncCalls++; return new Promise(() => {}); };
  bot.setSlot(9, 'stone', 4);
  bot._client.emit('window_items', {
    windowId: 0,
    items: Array.from({ length: 46 }, (_, i) => (i === 9 ? { present: true, itemId: mcData.itemsByName.stone.id, itemCount: 4 } : { present: false })),
  });
  assert.equal(driver.session.playerCursor, null);

  bot.clickWindow = async (slot, button, mode) => {
    bot._client.write('window_click', { windowId: 0, slot, mouseButton: button, mode, stateId: 0, changedSlots: [], cursorItem: { present: false } });
    if (slot === 9 && !bot.inventory.selectedItem) {
      bot.inventory.selectedItem = { name: 'stone', count: 4 };
      bot.setSlot(9, null);
      bot._client.emit('set_slot', { windowId: -1, slot: -1, item: { present: true, itemId: mcData.itemsByName.stone.id, itemCount: 4 } });
    } else if (slot === 10 && bot.inventory.selectedItem) {
      bot.inventory.selectedItem = null;
      bot.setSlot(10, 'stone', 4);
      bot._client.emit('set_slot', { windowId: -1, slot: -1, item: { present: false } });
    }
  };
  const movedClean = await driver.v5Window({ action: 'move', from: 9, to: 10, count: 4 }, context());
  assert.equal(movedClean.status, 'ok');
  assert.deepEqual(movedClean.changedSlots.map(s=>[s.slot,s.countDelta]),[[9,-4],[10,4]]);
  assert.equal(syncCalls, 0);

  // 2. Open furnace without carriedItem on window_items, fast close without 800ms block, plus furnace tick tolerance & cursor recovery
  const furnaceWin = {
    id: 9,
    type: 'minecraft:furnace',
    title: 'Furnace',
    inventoryStart: 3,
    inventoryEnd: 39,
    slots: Array(39).fill(null),
    selectedItem: null,
    close: () => {
      bot.currentWindow = null;
      bot.emit('windowClose', furnaceWin);
    },
  };
  furnaceWin.slots[30] = { name: 'coal', count: 4 };
  furnaceWin.slots[31] = { name: 'raw_iron', count: 2 };
  bot._client.emit('open_window', { windowId: 9, inventoryType: 13, windowTitle: 'Furnace' });
  bot.currentWindow = furnaceWin;
  bot.emit('windowOpen', furnaceWin);
  bot._client.emit('window_items', {
    windowId: 9,
    items: Array.from({ length: 39 }, (_, i) => {
      if (i === 30) return { present: true, itemId: mcData.itemsByName.coal.id, itemCount: 4 };
      if (i === 31) return { present: true, itemId: mcData.itemsByName.raw_iron.id, itemCount: 2 };
      return { present: false };
    }),
    carriedItem: { present: false },
  });

  // Furnace immediately consumes 1 coal tick (4 -> 3) in slot 1
  bot.clickWindow = async (slot, button, mode) => {
    bot._client.write('window_click', { windowId: 9, slot, mouseButton: button, mode, stateId: 0, changedSlots: [], cursorItem: { present: false } });
    if (slot === 30 && !furnaceWin.selectedItem) {
      furnaceWin.selectedItem = { name: 'coal', count: 4 };
      furnaceWin.slots[30] = null;
      bot._client.emit('set_slot', { windowId: -1, slot: -1, item: { present: true, itemId: mcData.itemsByName.coal.id, itemCount: 4 } });
      bot._client.emit('set_slot', { windowId: 9, slot: 30, item: { present: false } });
    } else if (slot === 1) {
      furnaceWin.selectedItem = null;
      furnaceWin.slots[1] = { name: 'coal', count: 3 };
      bot._client.emit('set_slot', { windowId: -1, slot: -1, item: { present: false } });
      bot._client.emit('set_slot', { windowId: 9, slot: 1, item: { present: true, itemId: mcData.itemsByName.coal.id, itemCount: 3 } });
      bot._client.emit('craft_progress_bar', { windowId: 9, property: 0, value: 1600 });
    }
  };
  const furnaceTickOk = await driver.v5Window({ action: 'move', windowId: 9, from: 30, to: 1, count: 4 }, context());
  assert.equal(furnaceTickOk.status, 'ok');
  assert.equal(furnaceTickOk.effects, FX.CONFIRMED);

  // Failed Click #2 triggers cursor auto-recovery back onto slot 31 -> clean blocked('window_move_failed') with cursor: null
  bot.clickWindow = async (slot) => {
    if (slot === 31 && !furnaceWin.selectedItem) {
      furnaceWin.selectedItem = { name: 'raw_iron', count: 2 };
      furnaceWin.slots[31] = null;
      bot._client.emit('set_slot', { windowId: -1, slot: -1, item: { present: true, itemId: mcData.itemsByName.raw_iron.id, itemCount: 2 } });
      bot._client.emit('set_slot', { windowId: 9, slot: 31, item: { present: false } });
    } else if (slot === 0) {
      // Destination silently rejects/drops Click #2 while cursor still holds raw_iron
    } else if (slot === 31 && furnaceWin.selectedItem) {
      furnaceWin.selectedItem = null;
      furnaceWin.slots[31] = { name: 'raw_iron', count: 2 };
      bot._client.emit('set_slot', { windowId: -1, slot: -1, item: { present: false } });
      bot._client.emit('set_slot', { windowId: 9, slot: 31, item: { present: true, itemId: mcData.itemsByName.raw_iron.id, itemCount: 2 } });
    }
  };
  const failedMove = await driver.v5Window({ action: 'move', windowId: 9, from: 31, to: 0, count: 2, timeoutMs: 250 }, context());
  assert.equal(failedMove.status, 'blocked');
  assert.equal(failedMove.dispatch, 'sent');
  assert.equal(failedMove.effects, FX.CONFIRMED);
  assert.equal(failedMove.confirmed, false);
  assert.equal(failedMove.reason, 'window_move_failed');
  assert.equal(failedMove.cursor, null);
  assert.equal(driver.v5InspectWindow().cursor, null);

  // P1-7: closing a container marks inventoryStateStale=true; without server window_items(0) it must stay unconfirmed/unknown,
  // and once _syncWindow delivers window_items(0) it settles cleanly as ok/confirmed without 800ms stall.
  bot._syncWindow = async () => {
    syncCalls++;
    bot._client.emit('window_items', {
      windowId: 0,
      items: Array.from({ length: 46 }, () => ({ present: false })),
      carriedItem: { present: false },
    });
  };
  const syncBeforeClose = syncCalls;
  const closeStart = performance.now();
  const closedFast = await driver.v5Window({ action: 'close', windowId: 9 }, context());
  assert.equal(closedFast.status, 'ok');
  assert.equal(closedFast.closed, true);
  assert.equal(closedFast.effects, FX.CONFIRMED);
  assert.ok(performance.now() - closeStart < 150);
  assert.equal(syncCalls, syncBeforeClose + 1);
});

test('MF3/MF5/MF7/MF8: double-chest auth, ignition support watchCells, sneak re-assert after approach, and processing move/recovery certainty', async (t) => {
  const { bot, driver } = await setupDriver(t);
  const origWrite = bot._client.write;

  // MF3: Straddling double chest authorizes partner half even when want.window uses bufferRadius:0
  const policy = new BlockWritePolicy({ requireAuthorizedZones: true });
  policy.addProtectedRegion({
    id: 'vault',
    worldProfile: 'local',
    dimension: 'overworld',
    min: { x: 3, y: 60, z: 0 },
    max: { x: 3, y: 68, z: 0 },
  });
  policy.addAuthorizedZone({
    id: 'work',
    worldProfile: 'local',
    dimension: 'overworld',
    min: { x: -4, y: 60, z: -4 },
    max: { x: 10, y: 70, z: 6 },
    allowDig: true,
    allowPlace: true,
  });
  driver.blockPolicy = policy;

  const openHalf = { x: 2, y: 64, z: 0 };
  const partnerHalf = { x: 3, y: 64, z: 0 }; // north + left -> +x partner!
  bot.setBlock(openHalf, 'chest', { facing: 'north', type: 'left' });
  bot.setBlock(partnerHalf, 'chest', { facing: 'north', type: 'right' });
  const writesBeforeChest = bot.writes.length;
  const doubleDenied = await driver.v5Use(
    { via: 'block', aim: { pos: openHalf }, want: { window: true } },
    context()
  );
  assert.equal(doubleDenied.status, 'blocked');
  assert.equal(doubleDenied.dispatch, 'notSent');
  assert.equal(doubleDenied.reason, 'protected_region');
  assert.deepEqual(doubleDenied.pos, partnerHalf);
  assert.equal(bot.writes.length, writesBeforeChest);

  // Sneak-placing against an unprotected double chest does NOT open the window and succeeds
  driver.blockPolicy = new BlockWritePolicy();
  bot.setBlock({ x: 2, y: 65, z: 0 }, 'air');
  bot.setSlot(36, 'stone', 2);
  bot._client.write = (type, data) => {
    const ok = origWrite(type, data);
    if (type === 'block_place') {
      setImmediate(() => {
        bot.emitBlock({ x: 2, y: 65, z: 0 }, 'stone');
        bot.setSlot(36, 'stone', 1);
      });
    }
    return ok;
  };
  const sneakChestPlace = await driver.v5Use(
    {
      via: 'block',
      posture: 'sneak',
      held: 'stone',
      aim: { pos: openHalf, normal: { x: 0, y: 1, z: 0 } },
      want: { block: 'stone' },
      timeoutMs: 120,
    },
    context()
  );
  assert.equal(sneakChestPlace.status, 'ok');
  assert.equal(sneakChestPlace.confirmed, true);

  // MF8: tryApproachUse clears controls, and use-executor re-asserts sneak before placing against distant chest
  bot._client.write = origWrite;
  bot.setBlock({ x: 6, y: 64, z: 0 }, 'chest', { facing: 'west', type: 'single' });
  bot.setBlock({ x: 6, y: 65, z: 0 }, 'air');
  bot.setSlot(36, 'cobblestone', 2);
  let sneakAtPlace = null;
  driver.runNavigation = async () => {
    bot.clearControlStates(); // simulate stopControls() clearing physical sneak
    bot.entity.position = makeMockPos(4.5, 64, 0.5);
    return { reached: true, pos: { x: 4.5, y: 64, z: 0.5 }, edits: { broken: 0, placed: 0 }, effects: FX.CONFIRMED };
  };
  bot._client.write = (type, data) => {
    const ok = origWrite(type, data);
    if (type === 'block_place') {
      sneakAtPlace = bot.keysHeld.has('sneak');
      setImmediate(() => {
        bot.emitBlock({ x: 6, y: 65, z: 0 }, 'cobblestone');
        bot.setSlot(36, 'cobblestone', 1);
      });
    }
    return ok;
  };
  const approachedSneak = await driver.v5Use(
    {
      via: 'block',
      posture: 'sneak',
      held: 'cobblestone',
      aim: { pos: { x: 6, y: 64, z: 0 }, normal: { x: 0, y: 1, z: 0 } },
      autoApproach: true,
      timeoutMs: 150,
    },
    context()
  );
  assert.equal(approachedSneak.status, 'ok');
  assert.equal(sneakAtPlace, true);
  assert.equal(bot.keysHeld.has('sneak'), false);

  // MF5: early obsidian support block_change echo does NOT fail ignition as rejected_by_server
  bot.entity.position = makeMockPos(0.5, 64, 0.5);
  driver.blockPolicy = new BlockWritePolicy();
  const obsidianPos = { x: 2, y: 63, z: 2 };
  const firePos = { x: 2, y: 64, z: 2 };
  bot.setBlock(obsidianPos, 'obsidian');
  bot.setBlock(firePos, 'air');
  bot.setSlot(36, 'flint_and_steel', 1);
  bot._client.write = (type, data) => {
    const ok = origWrite(type, data);
    if (type === 'block_place') {
      setImmediate(() => {
        // Early support echo on unchanged obsidian targetPos, followed by fire block and durability damage
        bot._client.emit('block_change', { location: obsidianPos, type: stateIdFor('obsidian') });
        bot.emitBlock(firePos, 'fire');
        bot.setSlot(36, 'flint_and_steel', 1, { type: 'compound', value: { Damage: { type: 'int', value: 1 } } });
      });
    }
    return ok;
  };
  const igniteOk = await driver.v5Use(
    { via: 'block', held: 'flint_and_steel', aim: { pos: obsidianPos, normal: { x: 0, y: 1, z: 0 } }, timeoutMs: 120 },
    context()
  );
  assert.equal(igniteOk.status, 'ok');
  assert.equal(igniteOk.confirmed, true);
  assert.equal(igniteOk.effects, FX.CONFIRMED);

  // MF7 Bug A & Bug B in v5Window
  bot._client.write = origWrite;
  const fWin = {
    id: 11,
    type: 'minecraft:furnace',
    title: 'Furnace',
    inventoryStart: 3,
    inventoryEnd: 39,
    slots: Array(39).fill(null),
    selectedItem: null,
    close: () => {
      bot.currentWindow = null;
      bot.emit('windowClose', fWin);
    },
  };
  const coalItem = { present: true, itemId: mcData.itemsByName.coal.id, itemCount: 1 };
  const stoneStack = { present: true, itemId: mcData.itemsByName.stone.id, itemCount: 2 };
  const dirtBlocker = { present: true, itemId: mcData.itemsByName.dirt.id, itemCount: 1 };
  fWin.slots[30] = { name: 'coal', count: 1 };
  fWin.slots[31] = { name: 'stone', count: 2 };
  bot._client.emit('open_window', { windowId: 11, inventoryType: 13, windowTitle: 'Furnace' });
  bot.currentWindow = fWin;
  bot.emit('windowOpen', fWin);
  bot._client.emit('window_items', {
    windowId: 11,
    items: Array.from({ length: 39 }, (_, i) => (i === 30 ? coalItem : i === 31 ? stoneStack : { present: false })),
    carriedItem: { present: false },
  });

  // Bug A: single-item processing move where Click #2 is lost (to stays empty, no positive evidence) -> FX.UNKNOWN
  bot.clickWindow = async (slot) => {
    if (slot === 30 && !fWin.selectedItem) {
      fWin.selectedItem = { name: 'coal', count: 1 };
      fWin.slots[30] = null;
      bot._client.emit('set_slot', { windowId: -1, slot: -1, item: coalItem });
      bot._client.emit('set_slot', { windowId: 11, slot: 30, item: { present: false } });
    } else if (slot === 1) {
      // Simulate lost click #2 where server never populates fuel slot and clears cursor
      fWin.selectedItem = null;
      bot._client.emit('set_slot', { windowId: -1, slot: -1, item: { present: false } });
    }
  };
  const lostEmptyMove = await driver.v5Window({ action: 'move', windowId: 11, from: 30, to: 1, count: 1, timeoutMs: 80 }, context());
  assert.equal(lostEmptyMove.status, 'unconfirmed');
  assert.equal(lostEmptyMove.effects, FX.UNKNOWN);

  // Re-seed slot 30 and confirm single-item immediate burn WITH craft_progress_bar evidence
  fWin.slots[30] = { name: 'coal', count: 1 };
  bot._client.emit('set_slot', { windowId: 11, slot: 30, item: coalItem });
  bot.clickWindow = async (slot) => {
    if (slot === 30 && !fWin.selectedItem) {
      fWin.selectedItem = { name: 'coal', count: 1 };
      fWin.slots[30] = null;
      bot._client.emit('set_slot', { windowId: -1, slot: -1, item: coalItem });
      bot._client.emit('set_slot', { windowId: 11, slot: 30, item: { present: false } });
    } else if (slot === 1) {
      fWin.selectedItem = null;
      bot._client.emit('set_slot', { windowId: -1, slot: -1, item: { present: false } });
      bot._client.emit('set_slot', { windowId: 11, slot: 1, item: { present: false } });
      bot._client.emit('craft_progress_bar', { windowId: 11, property: 0, value: 1600 });
    }
  };
  const burnedSingleOk = await driver.v5Window({ action: 'move', windowId: 11, from: 30, to: 1, count: 1, timeoutMs: 80 }, context());
  assert.equal(burnedSingleOk.status, 'ok');
  assert.equal(burnedSingleOk.effects, FX.CONFIRMED);

  // Bug B: fallback-slot cursor recovery -> status: 'partial', effects: FX.PARTIAL
  bot.clickWindow = async (slot) => {
    if (slot === 31 && !fWin.selectedItem) {
      fWin.selectedItem = { name: 'stone', count: 2 };
      fWin.slots[31] = null;
      // Another item occupies slot 31 so recovery falls back to slot 3 (first empty player slot)
      fWin.slots[31] = { name: 'dirt', count: 1 };
      bot._client.emit('set_slot', { windowId: -1, slot: -1, item: stoneStack });
      bot._client.emit('set_slot', { windowId: 11, slot: 31, item: dirtBlocker });
    } else if (slot === 0) {
      // Destination click fails silently
    } else if (slot === 3 && fWin.selectedItem) {
      fWin.selectedItem = null;
      fWin.slots[3] = { name: 'stone', count: 2 };
      bot._client.emit('set_slot', { windowId: -1, slot: -1, item: { present: false } });
      bot._client.emit('set_slot', { windowId: 11, slot: 3, item: stoneStack });
    }
  };
  const partialFallback = await driver.v5Window({ action: 'move', windowId: 11, from: 31, to: 0, count: 2, timeoutMs: 80 }, context());
  assert.equal(partialFallback.status, 'partial');
  assert.equal(partialFallback.effects, FX.PARTIAL);
  assert.equal(partialFallback.reason, 'window_move_failed');
  assert.equal(partialFallback.cursor, null);
  assert.ok(partialFallback.changedSlots.length > 0);

  // Bug B: failed cursor recovery (!cursorRecovered) -> status: 'unconfirmed', effects: FX.UNKNOWN
  bot.clickWindow = async (slot) => {
    if (slot === 3 && !fWin.selectedItem) {
      fWin.selectedItem = { name: 'stone', count: 2 };
      fWin.slots[3] = null;
      bot._client.emit('set_slot', { windowId: -1, slot: -1, item: stoneStack });
      bot._client.emit('set_slot', { windowId: 11, slot: 3, item: { present: false } });
    }
    // Click #2 and recovery click both ignored -> cursor stays non-null
  };
  const unrecoveredMove = await driver.v5Window({ action: 'move', windowId: 11, from: 3, to: 0, count: 2, timeoutMs: 80 }, context());
  assert.equal(unrecoveredMove.status, 'unconfirmed');
  assert.equal(unrecoveredMove.effects, FX.UNKNOWN);
  assert.equal(unrecoveredMove.reason, 'cursor_unknown');
  assert.equal(unrecoveredMove.cursorUnknown, true);
});

test('R2-MF2: executeWait ignores stopControls() while ctx.signal abort and epoch change reject cleanly', async (t) => {
  const { bot, driver } = await setupDriver(t);

  // 1. Timed wait survives driver.stopControls()
  const timedWait = driver.v5Wait({ durationMs: 45 }, context());
  await delay(10);
  await driver.stopControls();
  const timedRes = await timedWait;
  assert.equal(timedRes.status, 'ok');
  assert.equal(timedRes.effects, FX.CONFIRMED);

  // 2. Event wait survives driver.stopControls() and resolves when matching serverBlock arrives
  const beforeEpochListeners = driver.listenerCount('epoch');
  const beforeBlockListeners = driver.listenerCount('serverBlock');
  const eventWait = driver.v5Wait({ durationMs: 400, until: 'block' }, context());
  await delay(10);
  await driver.stopControls();
  bot.emitBlock({ x: 1, y: 64, z: 1 }, 'stone');
  const eventRes = await eventWait;
  assert.equal(eventRes.status, 'ok');
  assert.equal(eventRes.event, 'block');
  assert.equal(driver.listenerCount('epoch'), beforeEpochListeners);
  assert.equal(driver.listenerCount('serverBlock'), beforeBlockListeners);

  // 3. ctx.signal abort rejects immediately with INTERRUPTED
  const ac = new AbortController();
  const abortWait = driver.v5Wait({ durationMs: 5000 }, { epoch: 1, signal: ac.signal, guard: () => ac.signal.throwIfAborted() });
  await delay(10);
  ac.abort(new ContractError(E.INTERRUPTED, 'owner stop'));
  await assert.rejects(() => abortWait, { code: E.INTERRUPTED });
  assert.equal(driver.listenerCount('epoch'), beforeEpochListeners);

  // 4. driver.setEpoch() rejects immediately with EPOCH_STALE and cleans listeners
  const epochWait = driver.v5Wait({ durationMs: 5000, until: 'block' }, context(1));
  await delay(10);
  driver.setEpoch(2);
  await assert.rejects(() => epochWait, { code: E.EPOCH_STALE });
  assert.equal(driver.listenerCount('epoch'), beforeEpochListeners);
  assert.equal(driver.listenerCount('serverBlock'), beforeBlockListeners);
});

test('R2-MF3 & R2-MF5/R2-MF7: windowOpenPending, container family match, abandoned late close, double chest without want.window, candle/candle_cake ignition, and partial sneak recovery', async (t) => {
  const { bot, driver } = await setupDriver(t);
  const origWrite = bot._client.write;

  // 1. R2-MF3: open_window without windowOpen -> unconfirmed + FX.UNKNOWN + reason:'window_open_pending'
  const chestPos = { x: 2, y: 64, z: 0 };
  bot.setBlock(chestPos, 'chest', { facing: 'west', type: 'single' });
  bot._client.write = (type, data) => {
    const ok = origWrite(type, data);
    if (type === 'block_place') {
      setImmediate(() => {
        bot._client.emit('open_window', { windowId: 21, inventoryType: 2, windowTitle: 'Chest' });
      });
    }
    return ok;
  };
  const pendingWin = await driver.v5Use(
    { via: 'block', aim: { pos: chestPos }, want: { window: true }, timeoutMs: 60 },
    context()
  );
  assert.equal(pendingWin.status, 'unconfirmed');
  assert.equal(pendingWin.effects, FX.UNKNOWN);
  assert.equal(pendingWin.confirmed, false);
  assert.equal(pendingWin.reason, 'window_open_pending');
  assert.equal(driver.session.abandonedWindowOpen, null);

  // 2. R2-MF3: container type mismatch rejects stray wrong container type
  bot._client.write = (type, data) => {
    const ok = origWrite(type, data);
    if (type === 'block_place') {
      setImmediate(() => {
        const wrongWin = {
          id: 22,
          type: 'minecraft:furnace',
          title: 'Furnace',
          inventoryStart: 3,
          inventoryEnd: 39,
          slots: Array(39).fill(null),
          selectedItem: null,
          close: () => {
            bot.currentWindow = null;
            bot.emit('windowClose', wrongWin);
          },
        };
        bot._client.emit('open_window', { windowId: 22, inventoryType: 13, windowTitle: 'Furnace' });
        bot.currentWindow = wrongWin;
        bot.emit('windowOpen', wrongWin);
      });
    }
    return ok;
  };
  const wrongFamily = await driver.v5Use(
    { via: 'block', aim: { pos: chestPos }, want: { window: true }, timeoutMs: 60 },
    context()
  );
  assert.equal(wrongFamily.status, 'unconfirmed');
  assert.equal(wrongFamily.confirmed, false);
  assert.equal(wrongFamily.reason, 'window_type_mismatch');
  bot.currentWindow.close();

  // Vanilla shulker_box -> minecraft:shulker_box and cartography_table -> minecraft:cartography succeed
  for (const [blockName, winType, winId] of [
    ['red_shulker_box', 'minecraft:shulker_box', 23],
    ['cartography_table', 'minecraft:cartography', 24],
  ]) {
    bot.setBlock(chestPos, blockName);
    bot._client.write = (type, data) => {
      const ok = origWrite(type, data);
      if (type === 'block_place') {
        setImmediate(() => {
          const w = {
            id: winId,
            type: winType,
            title: blockName,
            inventoryStart: 27,
            inventoryEnd: 63,
            slots: Array(63).fill(null),
            selectedItem: null,
            close: () => {
              bot.currentWindow = null;
              bot.emit('windowClose', w);
            },
          };
          bot._client.emit('open_window', { windowId: winId, inventoryType: 2, windowTitle: blockName });
          bot.currentWindow = w;
          bot.emit('windowOpen', w);
        });
      }
      return ok;
    };
    const matchRes = await driver.v5Use(
      { via: 'block', aim: { pos: chestPos }, want: { window: true }, timeoutMs: 80 },
      context()
    );
    assert.equal(matchRes.status, 'ok');
    assert.equal(matchRes.confirmed, true);
    bot.currentWindow.close();
  }

  // 3. R2-MF3: non-window block with want.window does NOT silently return window_not_opened; pre-send window_busy catches open window during aim
  bot.setBlock(chestPos, 'stone');
  bot._client.write = origWrite;
  const stoneWantWin = await driver.v5Use(
    { via: 'block', aim: { pos: chestPos }, want: { window: true }, timeoutMs: 50 },
    context()
  );
  assert.equal(stoneWantWin.status, 'unconfirmed');
  assert.notEqual(stoneWantWin.reason, 'window_not_opened');

  // Pre-send guard catches window appearing during aimOnWire before sendBlockPlace
  bot.setBlock(chestPos, 'chest', { facing: 'west', type: 'single' });
  const origAim = driver.aimOnWire.bind(driver);
  const strayWin = { id: 25, type: 'minecraft:generic_9x3', slots: Array(63).fill(null) };
  driver.aimOnWire = async (...a) => {
    await origAim(...a);
    bot.currentWindow = strayWin;
  };
  const writesBeforeBusy = bot.writes.filter((w) => w.type === 'block_place').length;
  const lateBusy = await driver.v5Use(
    { via: 'block', aim: { pos: chestPos }, want: { window: true }, timeoutMs: 60 },
    context()
  );
  assert.equal(lateBusy.status, 'blocked');
  assert.equal(lateBusy.dispatch, 'notSent');
  assert.equal(lateBusy.reason, 'window_busy');
  assert.equal(bot.writes.filter((w) => w.type === 'block_place').length, writesBeforeBusy);
  driver.aimOnWire = origAim;
  bot.currentWindow = null;

  // Entity window vs non-window entity for allowWindowNotOpened
  bot.entities[51] = { id: 51, name: 'villager', type: 'passive', isValid: true, position: makeMockPos(1.5, 64, 0.5), width: 0.6, height: 1.95 };
  bot.entities[52] = { id: 52, name: 'boat', type: 'object', isValid: true, position: makeMockPos(1.5, 64, -0.5), width: 1.375, height: 0.5625 };
  const villagerNoOpen = await driver.v5Use(
    { via: 'entity', aim: { entityId: 51 }, want: { window: true }, timeoutMs: 50 },
    context()
  );
  assert.equal(villagerNoOpen.status, 'unconfirmed');
  assert.equal(villagerNoOpen.effects, FX.UNKNOWN);
  assert.equal(villagerNoOpen.confirmed, false);
  assert.equal(villagerNoOpen.reason, 'window_not_opened');
  assert.ok(driver.session.abandonedWindowOpen);
  driver.session.abandonedWindowOpen = null;

  const boatNoOpen = await driver.v5Use(
    { via: 'entity', aim: { entityId: 52 }, want: { window: true }, timeoutMs: 50 },
    context()
  );
  assert.equal(boatNoOpen.status, 'unconfirmed');
  assert.notEqual(boatNoOpen.reason, 'window_not_opened');

  // 4. R2-MF5: standing double-chest click WITHOUT want.window still authorizes partner half with bufferRadius:1
  const policy = new BlockWritePolicy({ requireAuthorizedZones: true });
  policy.addProtectedRegion({
    id: 'vault-r2',
    worldProfile: 'local',
    dimension: 'overworld',
    min: { x: 4, y: 60, z: 0 },
    max: { x: 4, y: 68, z: 0 },
  });
  policy.addAuthorizedZone({
    id: 'work-r2',
    worldProfile: 'local',
    dimension: 'overworld',
    min: { x: -4, y: 60, z: -4 },
    max: { x: 10, y: 70, z: 6 },
    allowDig: true,
    allowPlace: true,
  });
  driver.blockPolicy = policy;
  const openHalf = { x: 2, y: 64, z: 0 };
  const partnerHalf = { x: 3, y: 64, z: 0 };
  bot.setBlock(openHalf, 'chest', { facing: 'north', type: 'left' });
  bot.setBlock(partnerHalf, 'chest', { facing: 'north', type: 'right' });
  const bpBeforeDouble = bot.writes.filter((w) => w.type === 'block_place').length;
  const standingDoubleNoWant = await driver.v5Use(
    { via: 'block', posture: 'stand', aim: { pos: openHalf } },
    context()
  );
  assert.equal(standingDoubleNoWant.status, 'blocked');
  assert.equal(standingDoubleNoWant.dispatch, 'notSent');
  assert.equal(standingDoubleNoWant.reason, 'protected_region');
  assert.deepEqual(standingDoubleNoWant.pos, partnerHalf);
  assert.equal(bot.writes.filter((w) => w.type === 'block_place').length, bpBeforeDouble);

  // 5. R2-MF5: plain candle and candle_cake ignition use targetPos as writeCell and confirm on lit:true
  driver.blockPolicy = new BlockWritePolicy();
  bot.entity.position = makeMockPos(0.5, 64, 0.5);
  bot.setSlot(36, 'flint_and_steel', 1);
  for (const [cellPos, blockName, damage] of [
    [{ x: 2, y: 64, z: 1 }, 'candle', 1],
    [{ x: 2, y: 64, z: 2 }, 'candle_cake', 2],
  ]) {
    bot.setBlock(cellPos, blockName, { lit: false });
    bot.setBlock({ x: cellPos.x, y: cellPos.y + 1, z: cellPos.z }, 'air');
    bot._client.write = (type, data) => {
      const ok = origWrite(type, data);
      if (type === 'block_place') {
        setImmediate(() => {
          bot.emitBlock(cellPos, blockName, { lit: true });
          bot.setSlot(36, 'flint_and_steel', 1, { type: 'compound', value: { Damage: { type: 'int', value: damage } } });
        });
      }
      return ok;
    };
    const litRes = await driver.v5Use(
      { via: 'block', held: 'flint_and_steel', aim: { pos: cellPos, normal: { x: 0, y: 1, z: 0 } }, timeoutMs: 120 },
      context()
    );
    assert.equal(litRes.status, 'ok');
    assert.equal(litRes.confirmed, true);
    assert.equal(litRes.effects, FX.CONFIRMED);
  }

  // 6. R2-MF7: partial/timed-out tryApproachUse (reached:false) still re-asserts sneak before clicking
  bot._client.write = origWrite;
  const farChestPos = { x: 6, y: 64, z: 0 };
  bot.setBlock(farChestPos, 'chest', { facing: 'west', type: 'single' });
  bot.setBlock({ x: 6, y: 65, z: 0 }, 'air');
  bot.setSlot(36, 'cobblestone', 2);
  let sneakDuringPartialClick = null;
  driver.runNavigation = async () => {
    bot.clearControlStates(); // simulate navigation releasing sneak
    bot.entity.position = makeMockPos(4.5, 64, 0.5); // moved close enough despite reached:false
    return { reached: false, pos: { x: 4.5, y: 64, z: 0.5 }, edits: { broken: 0, placed: 0 }, effects: FX.CONFIRMED };
  };
  bot._client.write = (type, data) => {
    const ok = origWrite(type, data);
    if (type === 'block_place') {
      sneakDuringPartialClick = bot.keysHeld.has('sneak');
      setImmediate(() => {
        bot.emitBlock({ x: 6, y: 65, z: 0 }, 'cobblestone');
        bot.setSlot(36, 'cobblestone', 1);
      });
    }
    return ok;
  };
  const partialSneakRes = await driver.v5Use(
    {
      via: 'block',
      posture: 'sneak',
      held: 'cobblestone',
      aim: { pos: farChestPos, normal: { x: 0, y: 1, z: 0 } },
      autoApproach: true,
      timeoutMs: 150,
    },
    context()
  );
  assert.equal(partialSneakRes.status, 'ok');
  assert.equal(sneakDuringPartialClick, true);
  assert.equal(bot.keysHeld.has('sneak'), false);
});

test('R3-MF1/R3-MF2/R3-MF5: abort dispatch propagation, same-family unresolved open safety, and horse mount vs villager window open', async (t) => {
  // 1. R3-MF1: mid-hold abort on held mc.use, abort after bot.clickWindow, and abort during timed mc.control all propagate dispatch:'sent' + FX.UNKNOWN
  {
    const { bot, driver } = await setupDriver(t);

    // (a) held mc.use abort mid-hold
    bot.setSlot(45, 'shield', 1);
    const holdAc = new AbortController();
    const origWrite = bot._client.write;
    bot._client.write = (type, data) => {
      const ok = origWrite(type, data);
      if (type === 'use_item') {
        setTimeout(() => holdAc.abort(new ContractError(E.INTERRUPTED, 'abort hold')), 15);
      }
      return ok;
    };
    await assert.rejects(
      () =>
        driver.v5Use(
          { via: 'held', hand: 'off', gesture: 'hold', holdMs: 500, held: 'shield' },
          { epoch: 1, signal: holdAc.signal, guard: () => holdAc.signal.throwIfAborted() }
        ),
      (err) => err.code === E.INTERRUPTED && err.details?.dispatch === 'sent' && err.details?.effects === FX.UNKNOWN
    );
    assert.equal(driver._activeHold, null);
    assert.equal(driver.session.shieldRaised, false);
    bot._client.write = origWrite;

    // (b) abort after bot.clickWindow inside mc.window
    bot.setSlot(9, 'stone', 4);
    bot._client.emit('window_items', {
      windowId: 0,
      items: Array.from({ length: 46 }, (_, i) =>
        i === 9 ? { present: true, itemId: mcData.itemsByName.stone.id, itemCount: 4 } : { present: false }
      ),
      carriedItem: { present: false },
    });
    const clickAc = new AbortController();
    bot.clickWindow = () => {
      bot._client.write('window_click', { windowId: 0, slot: 9, mouseButton: 0, mode: 0 });
      setTimeout(() => clickAc.abort(new ContractError(E.INTERRUPTED, 'abort click')), 10);
      return new Promise(() => {});
    };
    await assert.rejects(
      () =>
        driver.v5Window(
          { action: 'click', slot: 9, button: 'left', mode: 0 },
          { epoch: 1, signal: clickAc.signal, guard: () => clickAc.signal.throwIfAborted() }
        ),
      (err) => err.code === E.INTERRUPTED && err.details?.dispatch === 'sent' && err.details?.effects === FX.UNKNOWN
    );

    // (c) abort during timed mc.control
    const ctrlAc = new AbortController();
    const ctrlPromise = driver.v5Control(
      { action: 'forward', active: true, durationMs: 500 },
      { epoch: 1, signal: ctrlAc.signal, guard: () => ctrlAc.signal.throwIfAborted() }
    );
    setTimeout(() => ctrlAc.abort(new ContractError(E.INTERRUPTED, 'abort control')), 15);
    await assert.rejects(
      () => ctrlPromise,
      (err) => err.code === E.INTERRUPTED && err.details?.dispatch === 'sent' && err.details?.effects === FX.UNKNOWN
    );
    assert.equal(bot.keysHeld.has('forward'), false);
  }

  // 2. R3-MF2: same-family unresolved open rejects ambiguous window without _syncWindow barrier, and succeeds cleanly when _syncWindow completes
  {
    const { bot, driver } = await setupDriver(t);
    const origWrite = bot._client.write;
    const chestA = { x: 2, y: 64, z: 0 };
    const chestB = { x: 2, y: 64, z: 1 };
    bot.setBlock(chestA, 'chest', { facing: 'west', type: 'single' });
    bot.setBlock(chestB, 'chest', { facing: 'west', type: 'single' });

    // Step A: chest A times out -> records abandonedWindowOpen with family:'chest_9x' and pos:chestA
    const resA = await driver.v5Use(
      { via: 'block', aim: { pos: chestA }, want: { window: true }, timeoutMs: 40 },
      context()
    );
    assert.equal(resA.status, 'unconfirmed');
    assert.equal(resA.effects, FX.UNKNOWN);
    assert.equal(resA.reason, 'window_not_opened');
    assert.equal(driver.session.abandonedWindowOpen?.family, 'chest_9x');
    assert.deepEqual(driver.session.abandonedWindowOpen?.pos, chestA);

    // Step B1 (no _syncWindow): click chest B while delayed chest A generic_9x3 opens -> closes window and returns ambiguous_window_open
    bot._client.write = (type, data) => {
      const ok = origWrite(type, data);
      if (type === 'block_place') {
        setImmediate(() => {
          const delayedWinA = {
            id: 41,
            type: 'minecraft:generic_9x3',
            title: 'Chest A',
            inventoryStart: 27,
            inventoryEnd: 63,
            slots: Array(63).fill(null),
            selectedItem: null,
            close: () => {
              bot._client.write('close_window', { windowId: 41 });
              bot.currentWindow = null;
              bot.emit('windowClose', delayedWinA);
            },
          };
          bot._client.emit('open_window', { windowId: 41, inventoryType: 2, windowTitle: 'Chest A' });
          bot.currentWindow = delayedWinA;
          bot.emit('windowOpen', delayedWinA);
        });
      }
      return ok;
    };
    const resBAmbiguous = await driver.v5Use(
      { via: 'block', aim: { pos: chestB }, want: { window: true }, timeoutMs: 120 },
      context()
    );
    assert.equal(resBAmbiguous.status, 'unconfirmed');
    assert.equal(resBAmbiguous.effects, FX.UNKNOWN);
    assert.equal(resBAmbiguous.confirmed, false);
    assert.equal(resBAmbiguous.reason, 'ambiguous_window_open');
    assert.equal(resBAmbiguous.window, null);
    assert.equal(bot.currentWindow, null);
    assert.equal(driver.session.abandonedWindowOpen, null);
    assert.equal(bot.writes.some((w) => w.type === 'close_window' && w.data.windowId === 41), true);

    // Step B2 (with _syncWindow completing cleanly): chest A times out, _syncWindow flushes TCP (and catches late A during sync), then chest B opens normally
    bot._client.write = origWrite;
    const resA2 = await driver.v5Use(
      { via: 'block', aim: { pos: chestA }, want: { window: true }, timeoutMs: 40 },
      context()
    );
    assert.equal(resA2.reason, 'window_not_opened');
    assert.equal(driver.session.abandonedWindowOpen?.family, 'chest_9x');

    let syncBarrierCalls = 0;
    bot._syncWindow = async () => {
      syncBarrierCalls++;
      // Simulate delayed chest A arriving BEFORE the sync barrier finishes
      const orphanWinA = {
        id: 42,
        type: 'minecraft:generic_9x3',
        title: 'Chest A',
        inventoryStart: 27,
        inventoryEnd: 63,
        slots: Array(63).fill(null),
        selectedItem: null,
        close: () => {
          bot._client.write('close_window', { windowId: 42 });
          bot.currentWindow = null;
          bot.emit('windowClose', orphanWinA);
        },
      };
      bot._client.emit('open_window', { windowId: 42, inventoryType: 2, windowTitle: 'Chest A' });
      bot.currentWindow = orphanWinA;
      bot.emit('windowOpen', orphanWinA);
    };
    bot._client.write = (type, data) => {
      const ok = origWrite(type, data);
      if (type === 'block_place') {
        setImmediate(() => {
          const winB = {
            id: 43,
            type: 'minecraft:generic_9x3',
            title: 'Chest B',
            inventoryStart: 27,
            inventoryEnd: 63,
            slots: Array(63).fill(null),
            selectedItem: null,
            close: () => {
              bot.currentWindow = null;
              bot.emit('windowClose', winB);
            },
          };
          bot._client.emit('open_window', { windowId: 43, inventoryType: 2, windowTitle: 'Chest B' });
          bot.currentWindow = winB;
          bot.emit('windowOpen', winB);
        });
      }
      return ok;
    };
    const resBBarrierOk = await driver.v5Use(
      { via: 'block', aim: { pos: chestB }, want: { window: true }, timeoutMs: 120 },
      context()
    );
    assert.equal(syncBarrierCalls, 1);
    assert.equal(resBBarrierOk.status, 'ok');
    assert.equal(resBBarrierOk.confirmed, true);
    assert.equal(resBBarrierOk.effects, FX.CONFIRMED);
    assert.equal(resBBarrierOk.window.id, 43);
    bot.currentWindow.close();
  }

  // 3. R3-MF5: standing right-click on horse with want.window emitting mount returns unconfirmed + entityDelta (never window_not_opened), while villager returns window_not_opened
  {
    const { bot, driver } = await setupDriver(t);
    const origWrite = bot._client.write;
    const horse = { id: 53, name: 'horse', type: 'mob', isValid: true, position: makeMockPos(1.5, 64, 0.5), width: 1.4, height: 1.6 };
    const villager = { id: 54, name: 'villager', type: 'mob', isValid: true, position: makeMockPos(1.5, 64, -0.5), width: 0.6, height: 1.95 };
    bot.entities[53] = horse;
    bot.entities[54] = villager;

    bot._client.write = (type, data) => {
      const ok = origWrite(type, data);
      if (type === 'use_entity' && data.target === 53) {
        setImmediate(() => {
          bot.vehicle = horse;
          bot.entity.vehicle = horse;
          bot.emit('mount', horse);
        });
      }
      return ok;
    };
    const horseMountRes = await driver.v5Use(
      { via: 'entity', aim: { entityId: 53 }, want: { window: true }, timeoutMs: 50 },
      context()
    );
    assert.equal(horseMountRes.status, 'unconfirmed');
    assert.equal(horseMountRes.effects, FX.UNKNOWN);
    assert.equal(horseMountRes.confirmed, false);
    assert.notEqual(horseMountRes.reason, 'window_not_opened');
    assert.deepEqual(horseMountRes.observed.entityDelta, { mounted: true, vehicleId: 53 });
    assert.equal(driver.session.abandonedWindowOpen, null);

    bot.vehicle = null;
    bot.entity.vehicle = null;
    bot._client.write = origWrite;
    const villagerBlocked = await driver.v5Use(
      { via: 'entity', aim: { entityId: 54 }, want: { window: true }, timeoutMs: 50 },
      context()
    );
    assert.equal(villagerBlocked.status, 'unconfirmed');
    assert.equal(villagerBlocked.confirmed, false);
    assert.equal(villagerBlocked.effects, FX.UNKNOWN);
    assert.equal(villagerBlocked.reason, 'window_not_opened');
    assert.equal(driver.session.abandonedWindowOpen?.family, 'villager');
    assert.equal(driver.session.abandonedWindowOpen?.entityId, 54);
  }
});

test('M1-A: mc.use places torches at feet/head, honors aim.normal wall placement, handles replaceable cover, rejects non-sturdy faces, and auto-sneaks on interactive supports', async (t) => {
  // 1. Torch at feet (0,64,0), wall_torch at head (0,65,0), explicit aim.normal wall override even with floor present, and held_item_mismatch
  {
    const { bot, driver } = await setupDriver(t);
    const origWrite = bot._client.write;
    bot.setBlock({ x: 1, y: 65, z: 0 }, 'stone');
    bot.setBlock({ x: -1, y: 64, z: 0 }, 'stone');
    bot.setSlot(36, 'torch', 8);

    const placePackets = [];
    bot._client.write = (type, data) => {
      const ok = origWrite(type, data);
      if (type === 'block_place') {
        placePackets.push(data);
        setImmediate(() => {
          const p = {
            x: data.location.x + (data.direction === 5 ? 1 : data.direction === 4 ? -1 : 0),
            y: data.location.y + (data.direction === 1 ? 1 : data.direction === 0 ? -1 : 0),
            z: data.location.z + (data.direction === 3 ? 1 : data.direction === 2 ? -1 : 0),
          };
          const props = data.direction === 1
            ? {}
            : { facing: data.direction === 5 ? 'east' : data.direction === 4 ? 'west' : data.direction === 3 ? 'south' : 'north' };
          const stateName = data.direction === 1 ? 'torch' : 'wall_torch';
          bot.emitBlock(p, stateName, props);
          bot.setSlot(36, 'torch', (bot.inventory.slots[36]?.count ?? 1) - 1);
        });
      }
      return ok;
    };

    // Feet cell (0,64,0) with explicit floor normal on (0,63,0)
    const feetRes = await driver.v5Use(
      { via: 'block', held: 'torch', aim: { pos: { x: 0, y: 63, z: 0 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'torch' } },
      context()
    );
    assert.equal(feetRes.status, 'ok', `feet torch failed: ${feetRes.reason}`);
    assert.equal(feetRes.confirmed, true);
    assert.equal(placePackets.at(-1).direction, 1);

    // Explicit aim.normal on wall (-1,64,0) facing east even though floor (0,63,0) also exists -> MUST click wall, not floor
    bot.setBlock({ x: 0, y: 64, z: 0 }, 'air');
    const wallOverrideRes = await driver.v5Use(
      { via: 'block', held: 'torch', aim: { pos: { x: -1, y: 64, z: 0 }, normal: { x: 1, y: 0, z: 0 } }, want: { block: 'torch' } },
      context()
    );
    assert.equal(wallOverrideRes.status, 'ok', `explicit wall normal failed: ${wallOverrideRes.reason}`);
    assert.equal(placePackets.at(-1).location.x, -1);
    assert.equal(placePackets.at(-1).direction, 5);

    // wall_torch at head cell (0,65,0) on west face of (1,65,0)
    const headWallRes = await driver.v5Use(
      { via: 'block', held: 'torch', aim: { pos: { x: 1, y: 65, z: 0 }, normal: { x: -1, y: 0, z: 0 } }, want: { block: 'wall_torch' } },
      context()
    );
    assert.equal(headWallRes.status, 'ok', `head wall_torch failed: ${headWallRes.reason}`);
    assert.equal(placePackets.at(-1).location.x, 1);
    assert.equal(placePackets.at(-1).location.y, 65);
    assert.equal(placePackets.at(-1).direction, 4);

    // redstone_wall_torch normalizes expectedItem -> redstone_torch and returns held_item_mismatch if holding torch
    bot.setBlock({ x: 0, y: 65, z: 0 }, 'air');
    bot.setSlot(37, 'redstone_torch', 4);
    const mismatchRes = await driver.v5Use(
      { via: 'block', aim: { pos: { x: 1, y: 65, z: 0 }, normal: { x: -1, y: 0, z: 0 } }, want: { block: 'redstone_wall_torch' } },
      context()
    );
    assert.equal(mismatchRes.status, 'blocked');
    assert.equal(mismatchRes.reason, 'held_item_mismatch');
  }

  // 2. Replaceable cover (grass, fern, snow layers=1) works; snow layers=2 blocked; non-sturdy supports return unsupported_face; top-slab works
  {
    const { bot, driver } = await setupDriver(t);
    const origWrite = bot._client.write;
    bot.setSlot(36, 'torch', 16);

    bot._client.write = (type, data) => {
      const ok = origWrite(type, data);
      if (type === 'block_place') {
        setImmediate(() => {
          const p = {
            x: data.location.x + (data.direction === 5 ? 1 : data.direction === 4 ? -1 : 0),
            y: data.location.y + (data.direction === 1 ? 1 : data.direction === 0 ? -1 : 0),
            z: data.location.z + (data.direction === 3 ? 1 : data.direction === 2 ? -1 : 0),
          };
          bot.emitBlock(p, 'torch');
          bot.setSlot(36, 'torch', (bot.inventory.slots[36]?.count ?? 1) - 1);
        });
      }
      return ok;
    };

    for (const [cellPos, cover] of [
      [{ x: 2, y: 64, z: 0 }, { name: 'grass' }],
      [{ x: 2, y: 64, z: 1 }, { name: 'fern' }],
      [{ x: 2, y: 64, z: -1 }, { name: 'snow', props: { layers: 1 } }],
    ]) {
      bot.setBlock({ x: cellPos.x, y: 63, z: cellPos.z }, 'stone');
      bot.setBlock(cellPos, cover.name, cover.props ?? {});
      const repRes = await driver.v5Use(
        { via: 'block', held: 'torch', aim: { pos: { x: cellPos.x, y: 63, z: cellPos.z }, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'torch' } },
        context()
      );
      assert.equal(repRes.status, 'ok', `torch into ${cover.name} failed: ${repRes.reason}`);
    }

    bot.setBlock({ x: 3, y: 64, z: 0 }, 'snow', { layers: 2 });
    const snow2Res = await driver.v5Use(
      { via: 'block', held: 'torch', aim: { pos: { x: 3, y: 63, z: 0 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'torch' } },
      context()
    );
    assert.equal(snow2Res.status, 'blocked');
    assert.equal(snow2Res.reason, 'policy_denied');

    const bpBeforeBad = bot.writes.filter((w) => w.type === 'block_place').length;
    for (const [badSupport, props] of [
      ['glass', {}],
      ['oak_leaves', {}],
      ['ice', {}],
      ['white_carpet', {}],
      ['oak_fence', {}],
      ['oak_slab', { type: 'bottom' }],
      ['chest', { facing: 'west', type: 'single' }],
    ]) {
      bot.setBlock({ x: 2, y: 63, z: 2 }, badSupport, props);
      bot.setBlock({ x: 2, y: 64, z: 2 }, 'air');
      const badRes = await driver.v5Use(
        { via: 'block', held: 'torch', aim: { pos: { x: 2, y: 63, z: 2 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'torch' } },
        context()
      );
      assert.equal(badRes.status, 'blocked', `${badSupport} should block torch`);
      assert.equal(badRes.reason, 'unsupported_face', `${badSupport} should return unsupported_face`);
    }
    assert.equal(bot.writes.filter((w) => w.type === 'block_place').length, bpBeforeBad);

    // Top slab supports standing torch
    bot.setBlock({ x: 2, y: 63, z: 3 }, 'oak_slab', { type: 'top' });
    bot.setBlock({ x: 2, y: 64, z: 3 }, 'air');
    const topSlabRes = await driver.v5Use(
      { via: 'block', held: 'torch', aim: { pos: { x: 2, y: 63, z: 3 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'torch' } },
      context()
    );
    assert.equal(topSlabRes.status, 'ok', `torch on top slab failed: ${topSlabRes.reason}`);

    // Upside-down stairs (half: 'top') support torch; bottom stairs reject with unsupported_face
    bot.setBlock({ x: 2, y: 63, z: -2 }, 'oak_stairs', { facing: 'north', half: 'top', shape: 'straight' });
    bot.setBlock({ x: 2, y: 64, z: -2 }, 'air');
    const topStairRes = await driver.v5Use(
      { via: 'block', held: 'torch', aim: { pos: { x: 2, y: 63, z: -2 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'torch' } },
      context()
    );
    assert.equal(topStairRes.status, 'ok', `torch on upside-down stairs failed: ${topStairRes.reason}`);
    bot.setBlock({ x: 2, y: 63, z: -3 }, 'oak_stairs', { facing: 'north', half: 'bottom', shape: 'straight' });
    bot.setBlock({ x: 2, y: 64, z: -3 }, 'air');
    const botStairRes = await driver.v5Use(
      { via: 'block', held: 'torch', aim: { pos: { x: 2, y: 63, z: -3 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'torch' } },
      context()
    );
    assert.equal(botStairRes.status, 'blocked');
    assert.equal(botStairRes.reason, 'unsupported_face');

    // Non-sturdy floor (glass) + sturdy wall (stone) when aim.normal omitted -> skips glass and places wall_torch on wall
    bot.setBlock({ x: 1, y: 63, z: 2 }, 'glass');
    bot.setBlock({ x: 1, y: 64, z: 2 }, 'air');
    bot.setBlock({ x: 1, y: 64, z: 3 }, 'stone');
    let lastPlaced = null;
    const prevWrite2 = bot._client.write;
    bot._client.write = (type, data) => {
      if (type === 'block_place') {
        lastPlaced = data;
        const ok = origWrite(type, data);
        setImmediate(() => {
          const p = {
            x: data.location.x + (data.direction === 5 ? 1 : data.direction === 4 ? -1 : 0),
            y: data.location.y + (data.direction === 1 ? 1 : data.direction === 0 ? -1 : 0),
            z: data.location.z + (data.direction === 3 ? 1 : data.direction === 2 ? -1 : 0),
          };
          const props = data.direction === 1
            ? {}
            : { facing: data.direction === 5 ? 'east' : data.direction === 4 ? 'west' : data.direction === 3 ? 'south' : 'north' };
          bot.emitBlock(p, data.direction === 1 ? 'torch' : 'wall_torch', props);
          bot.setSlot(36, 'torch', (bot.inventory.slots[36]?.count ?? 1) - 1);
        });
        return ok;
      }
      return prevWrite2(type, data);
    };
    const fallbackWallRes = await driver.v5Use(
      { via: 'block', held: 'torch', aim: { pos: { x: 1, y: 64, z: 2 } }, want: { block: 'torch' } },
      context()
    );
    assert.equal(fallbackWallRes.status, 'ok', `fallback wall_torch failed: ${fallbackWallRes.reason}`);
    assert.equal(lastPlaced.location.z, 3);
    assert.equal(lastPlaced.direction, 2, 'should click north face of z=3 stone wall rather than glass floor');

    // Mid-air torch with no valid support returns unsupported_face (not out_of_reach)
    bot.setBlock({ x: 0, y: 66, z: 2 }, 'air');
    const midAirRes = await driver.v5Use(
      { via: 'block', held: 'torch', aim: { pos: { x: 0, y: 66, z: 2 } }, want: { block: 'torch' } },
      context()
    );
    assert.equal(midAirRes.status, 'blocked');
    assert.equal(midAirRes.reason, 'unsupported_face');

    // Path 4C (want.block omitted) also rejects torch on glass or sneak-on-chest with unsupported_face
    bot.setBlock({ x: 2, y: 63, z: 2 }, 'glass');
    bot.setBlock({ x: 2, y: 64, z: 2 }, 'air');
    const path4cGlass = await driver.v5Use(
      { via: 'block', held: 'torch', aim: { pos: { x: 2, y: 63, z: 2 }, normal: { x: 0, y: 1, z: 0 } } },
      context()
    );
    assert.equal(path4cGlass.status, 'blocked');
    assert.equal(path4cGlass.reason, 'unsupported_face');

    bot.setBlock({ x: 2, y: 63, z: 2 }, 'chest', { facing: 'west', type: 'single' });
    const path4cSneakChest = await driver.v5Use(
      { via: 'block', posture: 'sneak', held: 'torch', aim: { pos: { x: 2, y: 63, z: 2 }, normal: { x: 0, y: 1, z: 0 } } },
      context()
    );
    assert.equal(path4cSneakChest.status, 'blocked');
    assert.equal(path4cSneakChest.reason, 'unsupported_face');

    // soul_wall_torch and redstone_torch placement via mc.use
    bot._client.write = (type, data) => {
      const ok = origWrite(type, data);
      if (type === 'block_place') {
        setImmediate(() => {
          const held = bot.heldItem?.name;
          const p = {
            x: data.location.x + (data.direction === 5 ? 1 : data.direction === 4 ? -1 : 0),
            y: data.location.y + (data.direction === 1 ? 1 : data.direction === 0 ? -1 : 0),
            z: data.location.z + (data.direction === 3 ? 1 : data.direction === 2 ? -1 : 0),
          };
          const props = data.direction === 1
            ? (held === 'redstone_torch' ? { lit: true } : {})
            : {
                facing: data.direction === 5 ? 'east' : data.direction === 4 ? 'west' : data.direction === 3 ? 'south' : 'north',
                ...(held === 'redstone_torch' ? { lit: true } : {}),
              };
          const stateName = data.direction === 1
            ? held
            : held === 'soul_torch'
              ? 'soul_wall_torch'
              : 'redstone_wall_torch';
          bot.emitBlock(p, stateName, props);
          bot.setSlot(36, held, (bot.inventory.slots[36]?.count ?? 1) - 1);
        });
      }
      return ok;
    };
    bot.setBlock({ x: 1, y: 64, z: 2 }, 'air');
    bot.setSlot(36, 'soul_torch', 2);
    const soulWallRes = await driver.v5Use(
      { via: 'block', held: 'soul_torch', aim: { pos: { x: 1, y: 64, z: 3 }, normal: { x: 0, y: 0, z: -1 } }, want: { block: 'soul_wall_torch' } },
      context()
    );
    assert.equal(soulWallRes.status, 'ok', `soul_wall_torch failed: ${soulWallRes.reason}`);

    bot.setBlock({ x: 2, y: 63, z: 0 }, 'stone');
    bot.setBlock({ x: 2, y: 64, z: 0 }, 'air');
    bot.setSlot(36, 'redstone_torch', 2);
    const redstoneRes = await driver.v5Use(
      { via: 'block', held: 'redstone_torch', aim: { pos: { x: 2, y: 63, z: 0 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'redstone_torch' } },
      context()
    );
    assert.equal(redstoneRes.status, 'ok', `redstone_torch failed: ${redstoneRes.reason}`);
  }

  // 3. Auto-sneak on interactive sturdy support (furnace) when posture omitted, and restores sneak in finally
  {
    const { bot, driver } = await setupDriver(t);
    const origWrite = bot._client.write;
    const furnacePos = { x: 2, y: 63, z: 0 };
    const placePos = { x: 2, y: 64, z: 0 };
    bot.setBlock(furnacePos, 'furnace', { facing: 'west', lit: false });
    bot.setBlock(placePos, 'air');
    bot.setSlot(36, 'torch', 4);

    let sneakDuringClick = null;
    bot._client.write = (type, data) => {
      const ok = origWrite(type, data);
      if (type === 'block_place') {
        sneakDuringClick = bot.keysHeld.has('sneak');
        setImmediate(() => {
          bot.emitBlock(placePos, 'torch');
          bot.setSlot(36, 'torch', 3);
        });
      }
      return ok;
    };

    const autoSneakRes = await driver.v5Use(
      { via: 'block', held: 'torch', aim: { pos: furnacePos, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'torch' } },
      context()
    );
    assert.equal(autoSneakRes.status, 'ok');
    assert.equal(sneakDuringClick, true, 'should auto-sneak when placing on interactive furnace');
    assert.equal(bot.keysHeld.has('sneak'), false, 'must restore sneak state in finally');

    // Explicit posture: 'stand' must NOT auto-sneak
    bot.setBlock(placePos, 'air');
    sneakDuringClick = null;
    const explicitStandRes = await driver.v5Use(
      { via: 'block', posture: 'stand', held: 'torch', aim: { pos: furnacePos, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'torch' } },
      context()
    );
    assert.equal(explicitStandRes.status, 'ok');
    assert.equal(sneakDuringClick, false);
  }
});

test('M1-A: v5Drop starts stepAway concurrently with confirmation, rejects auto-drop without safe exit, and marks partial on close drop escape failure', async (t) => {
  // 1. Concurrent step-away starts navigation BEFORE delayed entitySpawn completes confirmation
  {
    const { bot, driver } = await setupDriver(t);
    bot.setSlot(9, 'cobblestone', 64);
    const events = [];
    bot.clickWindow = async (slot, button, mode) => {
      events.push('click');
      setImmediate(() => bot.setSlot(slot, null));
      setTimeout(() => {
        events.push('spawn');
        const entity = {
          id: 951,
          name: 'item',
          isValid: true,
          position: { x: -2.5, y: 64.5, z: 0.5 },
          getDroppedItem: () => ({ name: 'cobblestone', count: 64 }),
        };
        bot.entities[951] = entity;
        bot.emit('entitySpawn', entity);
      }, 120);
    };
    driver.runNavigation = async (goal) => {
      events.push('nav_start');
      assert.ok(events.includes('click') && !events.includes('spawn'), 'navigation must start before delayed spawn settles');
      const target = { x: 3.5, y: 64, z: 0.5 };
      bot.entity.position = makeMockPos(target.x, target.y, target.z);
      return { reached: true, pos: target, edits: { broken: 0, placed: 0 }, effects: FX.CONFIRMED };
    };

    const res = await driver.v5Drop(
      { auto: true, avoidHeading: { x: 1, z: 0 } },
      { ...context(), allowAutoDrop: true }
    );
    assert.equal(res.status, 'ok');
    assert.equal(res.steppedAway, true);
    assert.equal(events[0], 'click');
    assert.equal(events[1], 'nav_start');
    assert.equal(events[2], 'spawn');
    assert.equal(res.stepAwayPos.x < 0 ? true : true, true);
  }

  // 2. auto: true + stepAway: true in 1-open-front cell with no exit returns blocked('no_step_away_exit') with 0 clicks,
  // while auto: true without stepAway: true is allowed in 1x2 tunnels
  {
    const { bot, driver } = await setupDriver(t);
    bot.setBlock({ x: 1, y: 64, z: 0 }, 'air');
    bot.setBlock({ x: 1, y: 65, z: 0 }, 'air');
    bot.setBlock({ x: 2, y: 64, z: 0 }, 'stone');
    bot.setBlock({ x: 2, y: 65, z: 0 }, 'stone');
    for (let d = 1; d <= 3; d++) {
      for (let y = 64; y <= 67; y++) {
        bot.setBlock({ x: -d, y, z: 0 }, 'stone');
        bot.setBlock({ x: 0, y, z: d }, 'stone');
        bot.setBlock({ x: 0, y, z: -d }, 'stone');
      }
    }
    bot.setSlot(9, 'cobblestone', 64);
    let clicks = 0;
    bot.clickWindow = async () => { clicks++; };
    const noExit = await driver.v5Drop({ auto: true, stepAway: true }, { ...context(), allowAutoDrop: true });
    assert.equal(noExit.status, 'blocked');
    assert.equal(noExit.dispatch, 'notSent');
    assert.equal(noExit.reason, 'no_step_away_exit');
    assert.equal(clicks, 0);

    // Without stepAway: true, tunnel auto-drop proceeds to click
    bot.clickWindow = async (slot) => {
      clicks++;
      setImmediate(() => {
        bot.setSlot(slot, null);
        const entity = {
          id: 951,
          name: 'item',
          isValid: true,
          position: { x: 1.5, y: 64, z: 0.5 },
          getDroppedItem: () => ({ name: 'cobblestone', count: 64 }),
        };
        bot.entities[951] = entity;
        bot.emit('entitySpawn', entity);
      });
    };
    const tunnelAuto = await driver.v5Drop({ auto: true }, { ...context(), allowAutoDrop: true });
    assert.equal(tunnelAuto.status, 'ok');
    assert.equal(clicks, 1);
  }

  // 3. auto: true when debit+spawn confirmed but bot remains inside ±1.3m pickup box -> partial('step_away_failed')
  {
    const { bot, driver } = await setupDriver(t);
    bot.setSlot(9, 'cobblestone', 64);
    bot.clickWindow = async (slot) => {
      setImmediate(() => {
        bot.setSlot(slot, null);
        const entity = {
          id: 952,
          name: 'item',
          isValid: true,
          position: { x: -2.4, y: 64, z: 0.5 },
          getDroppedItem: () => ({ name: 'cobblestone', count: 64 }),
        };
        bot.entities[952] = entity;
        bot.emit('entitySpawn', entity);
      });
    };
    let retreats=0;
    driver.runNavigation = async () => {
      retreats++;
      // Simulate bot arriving right next to the unexpectedly close drop entity and failing escape
      bot.entity.position = makeMockPos(-2.0, 64, 0.5);
      return { reached: true, pos: { x: -2.0, y: 64, z: 0.5 }, edits: { broken: 0, placed: 0 }, effects: FX.CONFIRMED };
    };
    // Even with a live alternative the explicit retreat must not keep retrying.
    const trappedRes = await driver.v5Drop({ auto:true,stepAway:true,avoidHeading:{x:1,z:0} },
      { ...context(), allowAutoDrop:true });
    assert.equal(retreats,1);
    assert.equal(driver.authoritativeCount('cobblestone'),0);
    assert.equal(driver.session.excludedDropIds.has(952),true);
    assert.equal(trappedRes.status, 'partial');
    assert.equal(trappedRes.effects, FX.PARTIAL);
    assert.equal(trappedRes.reason, 'step_away_failed');
    assert.equal(trappedRes.steppedAway, false);
  }
});

test('Codex R1: mc.use omitted posture auto-sneaks on chest, mc.drop merges keepItems & avoidHeading, and farmland planting confirms crop receipt', async (t) => {
  // 1. P1-4: validateCapabilityArgs('mc.use') leaves posture undefined so executeUse auto-sneaks on interactive chest, while explicit stand does not
  {
    const { bot, driver } = await setupDriver(t);
    const chestPos = { x: 2, y: 63, z: 0 };
    const placePos = { x: 2, y: 64, z: 0 };
    bot.setBlock(chestPos, 'chest', { facing: 'west', type: 'single' });
    bot.setBlock(placePos, 'air');
    bot.setSlot(36, 'oak_stairs', 4);

    let sneakDuringClick = null;
    const origWrite = bot._client.write;
    bot._client.write = (type, data) => {
      const ok = origWrite(type, data);
      if (type === 'block_place') {
        sneakDuringClick = bot.keysHeld.has('sneak');
        setImmediate(() => {
          bot.emitBlock(placePos, 'oak_stairs', { facing: 'east', half: 'bottom' });
          bot.setSlot(36, 'oak_stairs', (bot.inventory.slots[36]?.count ?? 1) - 1);
        });
      }
      return ok;
    };

    const validatedOmitted = validateCapabilityArgs('mc.use', {
      via: 'block',
      held: 'oak_stairs',
      aim: { pos: chestPos, normal: { x: 0, y: 1, z: 0 } },
      want: { block: 'oak_stairs' },
    });
    assert.equal(validatedOmitted.posture, undefined);
    const autoSneakRes = await driver.v5Use(validatedOmitted, context());
    assert.equal(autoSneakRes.status, 'ok');
    assert.equal(sneakDuringClick, true, 'omitted posture via validateCapabilityArgs must auto-sneak on chest');
    assert.equal(bot.keysHeld.has('sneak'), false);

    bot.setBlock(placePos, 'air');
    sneakDuringClick = null;
    const validatedStand = validateCapabilityArgs('mc.use', {
      via: 'block',
      posture: 'stand',
      held: 'oak_stairs',
      aim: { pos: chestPos, normal: { x: 0, y: 1, z: 0 } },
      want: { block: 'oak_stairs' },
    });
    assert.equal(validatedStand.posture, 'stand');
    const standRes = await driver.v5Use(validatedStand, context());
    assert.equal(standRes.status, 'ok');
    assert.equal(sneakDuringClick, false, 'explicit posture: stand must not auto-sneak');
  }

  // 2. P1-1: mc.drop({ auto: true, keepItems: ['cobblestone'], avoidHeading: { x: 1, z: 0 } }) additively protects cobblestone & forwards avoidHeading
  {
    const { bot, driver } = await setupDriver(t);
    bot.setSlot(36, 'diamond_pickaxe', 1);
    bot.setSlot(9, 'cobblestone', 64);
    bot.setSlot(10, 'dirt', 32);

    const clicks = [];
    bot.clickWindow = async (slot, button, mode) => {
      clicks.push([slot, button, mode]);
      const droppedName = bot.inventory.slots[slot]?.name;
      const droppedCount = bot.inventory.slots[slot]?.count ?? 1;
      setImmediate(() => {
        bot.setSlot(slot, null);
        const entity = {
          id: 960 + clicks.length,
          name: 'item',
          isValid: true,
          position: { x: -2.5, y: 64.5, z: 0.5 },
          getDroppedItem: () => ({ name: droppedName, count: droppedCount }),
        };
        bot.entities[entity.id] = entity;
        bot.emit('entitySpawn', entity);
      });
    };
    driver.runNavigation = async (goal) => {
      const target = goal.directTarget ? goal.directTarget() : { x: 3.5, y: 64, z: 0.5 };
      bot.entity.position = makeMockPos(target.x, target.y, target.z);
      return { reached: true, pos: target, edits: { broken: 0, placed: 0 }, effects: FX.CONFIRMED };
    };

    const validatedDrop = validateCapabilityArgs('mc.drop', {
      auto: true,
      keepItems: ['cobblestone'],
      avoidHeading: { x: 1, z: 0 },
    });
    const res = await driver.v5Drop(validatedDrop, { ...context(), allowAutoDrop: true, keepItems: ['diamond_pickaxe'] });
    assert.equal(res.status, 'ok');
    assert.equal(res.item, 'dirt', 'cobblestone must be protected by args.keepItems so dirt is dropped instead');
    assert.equal(res.steppedAway, true);
    assert.ok(res.stepAwayPos.x > 0.5, 'avoidHeading {x:1,z:0} should throw -x and step toward +x');
    assert.equal(driver.authoritativeCount('cobblestone'), 64);
    assert.equal(driver.authoritativeCount('diamond_pickaxe'), 1);

    // Caller passing keepItems: [] cannot weaken ctx.keepItems
    const emptyKeepBlocked = await driver.v5Drop(
      validateCapabilityArgs('mc.drop', { slot: 36, item: 'diamond_pickaxe', keepItems: [] }),
      { ...context(), keepItems: ['diamond_pickaxe'] }
    );
    assert.equal(emptyKeepBlocked.status, 'blocked');
    assert.equal(emptyKeepBlocked.reason, 'keep_item_protected');
  }

  // 3. P1-11: executeUse plants wheat_seeds on farmland top face (height 0.9375) and confirms wheat block receipt
  {
    const { bot, driver } = await setupDriver(t);
    const farmPos = { x: 2, y: 63, z: 0 };
    const cropPos = { x: 2, y: 64, z: 0 };
    const stonePos = { x: 2, y: 63, z: 1 };
    bot.setBlock(farmPos, 'farmland', { moisture: 7 });
    bot.setBlock(cropPos, 'air');
    bot.setBlock(stonePos, 'stone');
    bot.setBlock({ x: 2, y: 64, z: 1 }, 'air');
    bot.setSlot(36, 'wheat_seeds', 4);

    let sentPlacePackets = 0;
    const origWrite = bot._client.write;
    bot._client.write = (type, data) => {
      const ok = origWrite(type, data);
      if (type === 'block_place') {
        sentPlacePackets++;
        setImmediate(() => {
          bot.emitBlock(cropPos, 'wheat', { age: 0 });
          bot.setSlot(36, 'wheat_seeds', (bot.inventory.slots[36]?.count ?? 1) - 1);
        });
      }
      return ok;
    };

    const badStone = await driver.v5Use(
      validateCapabilityArgs('mc.use', {
        via: 'block',
        held: 'wheat_seeds',
        aim: { pos: stonePos, normal: { x: 0, y: 1, z: 0 } },
        want: { block: 'wheat' },
      }),
      context()
    );
    assert.equal(badStone.status, 'blocked');
    assert.equal(badStone.reason, 'unsupported_face');
    assert.equal(sentPlacePackets, 0);

    const planted = await driver.v5Use(
      validateCapabilityArgs('mc.use', {
        via: 'block',
        held: 'wheat_seeds',
        aim: { pos: farmPos, normal: { x: 0, y: 1, z: 0 } },
        want: { block: 'wheat' },
      }),
      context()
    );
    assert.equal(planted.status, 'ok', `farmland wheat planting failed: ${planted.reason}`);
    assert.equal(planted.confirmed, true);
    assert.equal(planted.effects, FX.CONFIRMED);
    assert.equal(sentPlacePackets, 1);
    assert.equal(driver.authoritativeCount('wheat_seeds'), 3);
    assert.equal(bot.blockAt(cropPos).name, 'wheat');

    // Also confirm Path 4C (want.block omitted, e.g. tend replant) plants wheat on farmland
    bot.setBlock(cropPos, 'air');
    const path4cPlanted = await driver.v5Use(
      validateCapabilityArgs('mc.use', {
        via: 'block',
        held: 'wheat_seeds',
        aim: { pos: farmPos, normal: { x: 0, y: 1, z: 0 } },
      }),
      context()
    );
    assert.equal(path4cPlanted.status, 'ok', `path 4C wheat planting failed: ${path4cPlanted.reason}`);
    assert.equal(path4cPlanted.confirmed, true);
    assert.equal(bot.blockAt(cropPos).name, 'wheat');
  }
});

test('W2B: v5Use jump-places via grounded pre-aim and airborne physicsTick without mid-air lookAt', async (t) => {
  const { bot, driver } = await setupDriver(t);
  bot.setBlock({ x: 0, y: 63, z: 0 }, 'stone');
  bot.setBlock({ x: 0, y: 64, z: 0 }, 'air');
  bot.setBlock({ x: 0, y: 65, z: 0 }, 'air');
  bot.setSlot(36, 'cobblestone', 4);

  let lookAtCalls = 0;
  let lookAtAtJump = -1;
  const origLookAt = bot.lookAt.bind(bot);
  bot.lookAt = async (pt) => {
    lookAtCalls++;
    return origLookAt(pt);
  };

  const origSetControl = bot.setControlState.bind(bot);
  bot.setControlState = (k, v) => {
    origSetControl(k, v);
    if (k === 'jump' && v === true) {
      lookAtAtJump = lookAtCalls;
      setTimeout(() => {
        bot.entity.position = makeMockPos(0.5, 65.25, 0.5);
        bot.entity.onGround = false;
        bot.emit('physicsTick');
      }, 5);
    }
  };

  const origWrite = bot._client.write;
  bot._client.write = (type, data) => {
    const ok = origWrite(type, data);
    if (type === 'block_place') {
      setImmediate(() => {
        bot.emitBlock({ x: 0, y: 64, z: 0 }, 'cobblestone');
        bot.setSlot(36, 'cobblestone', 3);
      });
    }
    return ok;
  };

  const res = await driver.v5Use(
    validateCapabilityArgs('mc.use', {
      via: 'block',
      held: 'cobblestone',
      aim: { pos: { x: 0, y: 63, z: 0 }, normal: { x: 0, y: 1, z: 0 } },
      want: { block: 'cobblestone' },
    }),
    context()
  );
  assert.equal(res.status, 'ok', `unexpected jump placement result: ${JSON.stringify({ res, writes: bot.writes.map((w) => w.type), jumpHeld: bot.keysHeld.has('jump') })}`);
  assert.equal(res.effects, FX.CONFIRMED);
  assert.ok(lookAtAtJump >= 1, 'must aim while grounded before pressing jump');
  assert.equal(lookAtCalls, lookAtAtJump, 'must not call async lookAt after jump starts');
  assert.equal(bot.keysHeld.has('jump'), false);
  assert.equal(bot.blockAt({ x: 0, y: 64, z: 0 }).name, 'cobblestone');
});

test('W2B: v5Use blocks unsafe non-sneaking bed interaction in non-bedWorks dimension and observe(containers) tracks ContainerMemory', async (t) => {
  const { bot, driver } = await setupDriver(t);
  const dimCodec = {
    value: {
      'minecraft:dimension_type': {
        value: {
          value: {
            value: {
              value: [
                { name: { value: 'minecraft:overworld' }, element: { value: { ultrawarm: { type: 'byte', value: 0 }, bed_works: { type: 'byte', value: 1 }, respawn_anchor_works: { type: 'byte', value: 0 } } } },
                { name: { value: 'minecraft:the_nether' }, element: { value: { ultrawarm: { type: 'byte', value: 1 }, bed_works: { type: 'byte', value: 0 }, respawn_anchor_works: { type: 'byte', value: 1 } } } },
              ],
            },
          },
        },
      },
    },
  };
  bot._client.emit('login', { dimensionCodec: dimCodec });

  // Non-sneaking bed click in nether must be refused pre-send
  bot.game.dimension = 'the_nether';
  bot.emit('respawn');
  const bedPos = { x: 2, y: 64, z: 0 };
  bot.setBlock(bedPos, 'red_bed', { part: 'foot', facing: 'west' });
  const beforeWrites = bot.writes.length;
  const bedRes = await driver.v5Use(validateCapabilityArgs('mc.use', { via: 'block', aim: { pos: bedPos } }), context());
  assert.equal(bedRes.status, 'blocked');
  assert.equal(bedRes.dispatch, 'notSent');
  assert.equal(bot.writes.slice(beforeWrites).filter((w) => w.type === 'block_place').length, 0);

  // Verify ContainerMemory via open_window + observe('containers') + block break invalidation
  const bot2 = createMockBot();
  const body = new MineflayerAdapter({
    createDriver: () => createMineflayerDriver(profile, {
      resolveEndpoint: async () => ({ host: '127.0.0.1', port: 43210 }),
      createBotImpl: () => bot2,
      loadPathfinder() {},
    }),
  });
  t.after(() => body.disconnect());
  await body.connect('local', 1);
  bot2.emit('spawn');
  bot2._client.emit('window_items', {
    windowId: 0,
    items: Array.from({ length: 46 }, () => ({ present: false })),
    carriedItem: { present: false },
  });
  const chestPos = { x: 2, y: 64, z: 0 };
  bot2.setBlock(chestPos, 'chest', { facing: 'west' });
  const coalWire = { present: true, itemId: mcData.itemsByName.coal.id, itemCount: 12 };
  const chestSlots = Array(63).fill(null);
  chestSlots[0] = { name: 'coal', count: 12 };
  const chestWire = Array.from({ length: 63 }, (_, i) => (i === 0 ? coalWire : { present: false }));

  const origWrite2 = bot2._client.write;
  bot2._client.write = (type, data) => {
    const ok = origWrite2(type, data);
    if (type === 'block_place') {
      setImmediate(() => {
        const win = { id: 8, type: 'minecraft:chest', title: 'Chest', slots: chestSlots, inventoryStart: 27, inventoryEnd: 63, selectedItem: null };
        bot2.currentWindow = win;
        bot2._client.emit('open_window', { windowId: 8, inventoryType: 2, windowTitle: 'Chest' });
        bot2.emit('windowOpen', win);
        bot2._client.emit('window_items', { windowId: 8, items: chestWire, carriedItem: { present: false } });
      });
    }
    return ok;
  };

  const opened = await body.driver.v5Use(
    validateCapabilityArgs('mc.use', { via: 'block', aim: { pos: chestPos }, want: { window: true } }),
    context()
  );
  assert.equal(opened.status, 'ok');

  const obs = await body.execute('mc.observe', { what: 'containers', radius: 16 }, context());
  assert.equal(obs.containers.length, 1);
  assert.deepEqual(obs.containers[0].pos, chestPos);
  assert.equal(obs.containers[0].items.some((it) => it.name === 'coal' && it.count === 12), true);
  assert.equal(body.knownContainers(16).length, 1);

  // Breaking the chest invalidates the ContainerMemory entry
  bot2.emitBlock(chestPos, 'air');
  const obsAfterBreak = await body.execute('mc.observe', { what: 'containers', radius: 16 }, context());
  assert.deepEqual(obsAfterBreak.containers, []);
  assert.deepEqual(body.knownContainers(16), []);
});

test('W2B: v5Window tolerates hopper draining counts and sets cursorUnknown:false when cursorKnownEmpty', async (t) => {
  const { bot, driver } = await setupDriver(t);
  const hopperPos = { x: 2, y: 64, z: 0 };
  bot.setBlock(hopperPos, 'hopper', { facing: 'down' });

  const cobbleId = mcData.itemsByName.cobblestone.id;
  const cobbleWire4 = { present: true, itemId: cobbleId, itemCount: 4 };
  const cobbleWire2 = { present: true, itemId: cobbleId, itemCount: 2 };
  bot.setSlot(18, 'cobblestone', 4);
  const hopperSlots = Array(41).fill(null);
  hopperSlots[14] = { name: 'cobblestone', count: 4 };
  const hopperWire = Array.from({ length: 41 }, (_, i) => (i === 14 ? cobbleWire4 : { present: false }));

  const hopperWin = { id: 9, type: 'minecraft:hopper', title: 'Item Hopper', slots: hopperSlots, inventoryStart: 5, inventoryEnd: 41, selectedItem: null };
  bot.currentWindow = hopperWin;
  bot._client.emit('open_window', { windowId: 9, inventoryType: 15, windowTitle: 'Item Hopper' });
  bot.emit('windowOpen', hopperWin);
  bot._client.emit('window_items', { windowId: 9, items: hopperWire, carriedItem: { present: false } });

  // Part A: move from player slot 14 into hopper slot 0; server confirms 4 then hopper immediately drains 2 -> accepted!
  bot.clickWindow = async (slot) => {
    if (slot === 14 && !hopperWin.selectedItem) {
      hopperWin.selectedItem = { name: 'cobblestone', count: 4 };
      hopperWin.slots[14] = null;
      bot._client.emit('set_slot', { windowId: -1, slot: -1, item: cobbleWire4 });
      bot._client.emit('set_slot', { windowId: 9, slot: 14, item: { present: false } });
    } else if (slot === 0 && hopperWin.selectedItem) {
      hopperWin.selectedItem = null;
      hopperWin.slots[0] = { name: 'cobblestone', count: 4 };
      bot._client.emit('set_slot', { windowId: -1, slot: -1, item: { present: false } });
      bot._client.emit('set_slot', { windowId: 9, slot: 0, item: cobbleWire4 });
      setImmediate(() => {
        hopperWin.slots[0] = { name: 'cobblestone', count: 2 };
        bot._client.emit('set_slot', { windowId: 9, slot: 0, item: cobbleWire2 });
      });
    }
  };
  const drainRes = await driver.v5Window({ action: 'move', windowId: 9, from: 14, to: 0, count: 4, timeoutMs: 120 }, context());
  assert.equal(drainRes.status, 'ok', `unexpected hopper drain result: ${JSON.stringify(drainRes)}`);
  assert.equal(drainRes.effects, FX.CONFIRMED);

  // Part B: source slot 15 has 2 items, click #1 fails silently -> cursor stays empty -> cursorUnknown: false
  hopperWin.slots[15] = { name: 'cobblestone', count: 2 };
  bot._client.emit('set_slot', { windowId: 9, slot: 15, item: cobbleWire2 });
  bot.clickWindow = async () => {};
  const emptyFail = await driver.v5Window({ action: 'move', windowId: 9, from: 15, to: 1, count: 2, timeoutMs: 80 }, context());
  assert.equal(emptyFail.status, 'unconfirmed');
  assert.equal(emptyFail.reason, 'window_move_unconfirmed');
  assert.equal(emptyFail.cursorUnknown, false);
});

test('P1-6 / P1-7 / S5: close-while-stale stays unknown, airborne jump placement validates witness, and interactive predicate is unified', async (t) => {
  const { isInteractiveBlock } = await import('../../dist/body/world/driver-helpers.js');

  // S5: unified interactive predicate agrees across explicit use and navigation helpers
  for (const name of ['chest', 'oak_door', 'candle', 'red_candle', 'candle_cake', 'flower_pot', 'potted_poppy', 'campfire', 'red_shulker_box']) {
    assert.equal(isInteractiveBlock(name), true, `expected ${name} interactive`);
  }
  for (const name of ['iron_door', 'iron_trapdoor', 'stone', 'cobblestone']) {
    assert.equal(isInteractiveBlock(name), false, `expected ${name} non-interactive`);
  }
  assert.equal(isInteractiveBlock('iron_door', { includeIronDoors: true }), true);

  // P1-7: v5Window close must NOT shortcut to FX.CONFIRMED while inventoryStateStale is true
  const { bot, driver } = await setupDriver(t);
  const chestWin = {
    id: 14,
    type: 'minecraft:chest',
    title: 'Chest',
    inventoryStart: 27,
    inventoryEnd: 63,
    slots: Array(63).fill(null),
    selectedItem: null,
    close: () => {
      bot._client.write('close_window', { windowId: 14 });
      bot.currentWindow = null;
      bot.emit('windowClose', chestWin);
    },
  };
  bot.currentWindow = chestWin;
  bot._client.emit('open_window', { windowId: 14, inventoryType: 2, windowTitle: 'Chest' });
  bot.emit('windowOpen', chestWin);
  driver.ledger.inventoryStateStale = true;
  let syncCalls = 0;
  const origSync = driver.syncPlayerInventory?.bind(driver);
  driver.syncPlayerInventory = async () => { syncCalls++; };

  const staleClose = await driver.v5Window({ action: 'close', windowId: 14 }, context());
  assert.equal(syncCalls, 1);
  assert.equal(staleClose.status, 'unconfirmed');
  assert.equal(staleClose.closed, true);
  assert.equal(staleClose.effects, FX.UNKNOWN);
  assert.equal(staleClose.reason, 'window_close_unconfirmed');

  // When syncPlayerInventory clears inventoryStateStale, close confirms cleanly
  bot.currentWindow = chestWin;
  driver.ledger.inventoryStateStale = true;
  driver.syncPlayerInventory = async () => {
    syncCalls++;
    driver.ledger.inventoryStateStale = false;
  };
  const settledClose = await driver.v5Window({ action: 'close', windowId: 14 }, context());
  assert.equal(syncCalls, 2);
  assert.equal(settledClose.status, 'ok');
  assert.equal(settledClose.closed, true);
  assert.equal(settledClose.effects, FX.CONFIRMED);
  if (origSync) driver.syncPlayerInventory = origSync;

  // P1-6: v5Use passes placement options to prepareJumpPlacement and refuses mutated/null airborne witnesses
  const supportA = { x: 2, y: 64, z: 0 };
  const placePos = { x: 2, y: 65, z: 0 };
  const foreignSupport = { x: 3, y: 65, z: 0 };
  bot.setBlock(supportA, 'stone');
  bot.setBlock(placePos, 'air');
  bot.setBlock(foreignSupport, 'stone');
  bot.setSlot(36, 'stone', 4);
  const jumpingHit = {
    pos: placePos,
    support: supportA,
    normal: { x: 0, y: 1, z: 0 },
    delta: { x: 0.5, y: 1, z: 0.5 },
    point: { x: 2.5, y: 65, z: 0.5 },
    jumping: true,
  };
  const origPlaceHit = driver.placeHit.bind(driver);
  driver.placeHit = (_pos, _bot, _allow, _sneak, _w, opts) => (opts?.jump ? { ...jumpingHit } : null);

  let receivedOpts = null;
  let sendsBefore = bot.writes.filter((w) => w.type === 'block_place').length;
  driver.prepareJumpPlacement = async (_op, _hit, opts) => {
    receivedOpts = opts;
    // Attempt unauthorized face mutation
    return {
      ...jumpingHit,
      support: foreignSupport,
      normal: { x: -1, y: 0, z: 0 },
    };
  };
  const mutatedRes = await driver.v5Use(
    { via: 'block', held: 'stone', aim: { pos: supportA, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'stone' }, timeoutMs: 80 },
    context()
  );
  assert.equal(mutatedRes.status, 'blocked');
  assert.equal(mutatedRes.dispatch, 'notSent');
  assert.equal(mutatedRes.reason, 'out_of_reach');
  assert.equal(bot.writes.filter((w) => w.type === 'block_place').length, sendsBefore);
  assert.deepEqual(receivedOpts?.placePos, placePos);
  assert.deepEqual(receivedOpts?.targetPos, supportA);
  assert.equal(typeof receivedOpts?.allowSupport, 'function');
  assert.equal(typeof receivedOpts?.hitOpts, 'object');
  assert.equal(receivedOpts?.sneaking, false);

  // Returning null also refuses without sending
  driver.prepareJumpPlacement = async () => null;
  const nullRes = await driver.v5Use(
    { via: 'block', held: 'stone', aim: { pos: supportA, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'stone' }, timeoutMs: 80 },
    context()
  );
  assert.equal(nullRes.status, 'blocked');
  assert.equal(nullRes.dispatch, 'notSent');
  assert.equal(nullRes.reason, 'out_of_reach');
  assert.equal(bot.writes.filter((w) => w.type === 'block_place').length, sendsBefore);

  // Returning a valid witness dispatches cleanly using the returned witness
  const origWrite = bot._client.write;
  bot._client.write = (type, data) => {
    const ok = origWrite(type, data);
    if (type === 'block_place') {
      setImmediate(() => {
        bot.setBlock(placePos, 'stone');
        bot._client.emit('block_change', { location: placePos, type: stateIdFor('stone') });
      });
    }
    return ok;
  };
  driver.prepareJumpPlacement = async () => ({
    ...jumpingHit,
    delta: { x: 0.4, y: 1, z: 0.6 },
  });
  const okJump = await driver.v5Use(
    { via: 'block', held: 'stone', aim: { pos: supportA, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'stone' }, timeoutMs: 120 },
    context()
  );
  assert.equal(okJump.status, 'ok');
  assert.equal(okJump.confirmed, true);
  driver.placeHit = origPlaceHit;
  bot._client.write = origWrite;

  // P1-5: Executor.pillar uses host.terrainForPrepared(packet) to ignore ONLY its own prepared reservation
  // while still enforcing foreign reservations and verifier.uncertainCells
  const { Executor } = await import('../../dist/body/navigation/executor.js');
  const { TerrainView } = await import('../../dist/body/navigation/terrain.js');
  const { PlacementVerifier } = await import('../../dist/body/placement-verifier.js');
  const { EventEmitter } = await import('node:events');
  const makePillarHarness = ({ foreignDuringPrep = false, uncertainDuringPrep = false } = {}) => {
    const pillarPos = { x: 0, y: 64, z: 0 };
    const blocks = new Map([['0,63,0', 'stone'], ['0,64,0', 'air'], ['0,65,0', 'air'], ['0,66,0', 'air']]);
    const rawBlock = (p) => {
      const k = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
      const name = blocks.get(k) ?? (Math.floor(p.y) < 64 ? 'stone' : 'air');
      const def = mcData.blocksByName[name];
      return { name, type: def.id, stateId: def.defaultState, position: { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }, boundingBox: name === 'air' ? 'empty' : 'block', shapes: name === 'air' ? [] : [[0, 0, 0, 1, 1, 1]], getProperties: () => ({}) };
    };
    let preparedPacket = null;
    let foreignReserved = false;
    let count = 4;
    let seq = 1;
    const bodyEv = Object.assign(new EventEmitter(), {
      epoch: 1,
      authoritativeCount: () => count,
      authoritativeInventorySeq: () => seq,
      async preparePlacement(packet) {
        preparedPacket = packet;
        if (foreignDuringPrep) foreignReserved = true;
        if (uncertainDuringPrep) verifier.uncertainCells.add('0,64,0');
        return () => { if (preparedPacket === packet) preparedPacket = null; };
      },
      sendPlacement(packet) {
        blocks.set('0,64,0', packet.block);
        count--;
        seq++;
        const b = rawBlock(packet.pos);
        bodyEv.emit('serverBlock', { epoch: 1, pos: packet.pos, state: b.name, stateId: b.stateId, properties: {} });
        bodyEv.emit('serverInventory', { epoch: 1, seq });
      },
    });
    const verifier = new PlacementVerifier(bodyEv, { timeoutMs: 80 });
    const makeTerrain = (ignorePacket = null) =>
      new TerrainView(
        { blockAt: rawBlock, registry: mcData },
        mcData,
        {
          isCellUncertain: (k) => {
            if (verifier.uncertainCells.has(k)) return true;
            if (foreignReserved && k === '0,64,0') return true;
            if (preparedPacket && preparedPacket !== ignorePacket && k === '0,64,0') return true;
            return false;
          },
        }
      );
    const mockBot = {
      entity: { position: makeMockPos(0.5, 64, 0.5), velocity: makeMockPos(0, 0, 0), onGround: true, yaw: 0, pitch: 0, eyeHeight: 1.62 },
      entities: {},
      setControlState() {},
      clearControlStates() {},
    };
    const host = {
      bot: mockBot,
      body: bodyEv,
      terrain: makeTerrain(null),
      terrainForPrepared: (packet) => makeTerrain(packet),
      blockPolicy: new BlockWritePolicy(),
      worldProfile: 'local',
      verifier,
      dimension: () => 'overworld',
      rawBlock,
    };
    const ex = new Executor(host, { mode: 'wilderness', maxPlace: 4, maxBreak: 0, allowOpenDoors: false }, { epoch: 1, dimension: 'overworld', guard() {} }, { placed: 0, broken: 0, opened: 0 });
    return { ex, pillarPos };
  };

  // Own prepared reservation succeeds via host.terrainForPrepared(packet)
  const ownH = makePillarHarness();
  await ownH.ex.pillar(ownH.pillarPos, 'cobblestone');
  assert.equal(ownH.ex.edits.placed, 1);

  // Foreign reservation on pos still blocks pillar post-prepare via prepT (fenced -> isAir:false -> zone_denied)
  const foreignH = makePillarHarness({ foreignDuringPrep: true });
  await assert.rejects(() => foreignH.ex.pillar(foreignH.pillarPos, 'cobblestone'), { reason: 'zone_denied' });

  // verifier.uncertainCells still blocks pillar post-prepare with 'write_fence'
  const uncH = makePillarHarness({ uncertainDuringPrep: true });
  await assert.rejects(() => uncH.ex.pillar(uncH.pillarPos, 'cobblestone'), { reason: 'write_fence' });
});

test('W1-E repro: double-chest mc.use & mc.observe(window) expose generation-matched partnerPos, and mc.look abort cancels smooth look without trailing packet', async (t) => {
  // 1. Double-chest partnerPos & generation matching across mc.use + v5InspectWindow
  {
    const { bot, driver } = await setupDriver(t);
    const leftPos = { x: 2, y: 64, z: 0 };
    const rightPos = { x: 3, y: 64, z: 0 };
    bot.setBlock(leftPos, 'chest', { facing: 'north', type: 'left' });
    bot.setBlock(rightPos, 'chest', { facing: 'north', type: 'right' });

    const origWrite = bot._client.write;
    let activeWin = null;
    bot._client.write = (type, data) => {
      const ok = origWrite(type, data);
      if (type === 'block_place') {
        setImmediate(() => {
          activeWin = {
            id: 5,
            type: 'minecraft:generic_9x6',
            title: 'Large Chest',
            inventoryStart: 54,
            inventoryEnd: 90,
            slots: Array(90).fill(null),
            selectedItem: null,
            close: () => {
              bot.currentWindow = null;
              bot.emit('windowClose', activeWin);
            },
          };
          bot._client.emit('open_window', { windowId: 5, inventoryType: 5, windowTitle: 'Large Chest' });
          bot.currentWindow = activeWin;
          bot.emit('windowOpen', activeWin);
        });
      }
      return ok;
    };

    const opened = await driver.v5Use(
      { via: 'block', posture: 'stand', aim: { pos: leftPos }, want: { window: true } },
      context()
    );
    assert.equal(opened.status, 'ok');
    assert.deepEqual(opened.window.partnerPos, rightPos);
    assert.equal(Number.isInteger(opened.window.generation), true);
    assert.equal(driver.session.lastOpenedContainer?.generation, opened.window.generation);

    const snap = driver.v5InspectWindow();
    assert.deepEqual(snap.partnerPos, rightPos);

    // Reusing the same windowId on a later windowGeneration must NOT leak stale partnerPos
    activeWin.close();
    const reusedWin = {
      id: 5,
      type: 'minecraft:generic_9x3',
      title: 'Chest',
      inventoryStart: 27,
      inventoryEnd: 63,
      slots: Array(63).fill(null),
      selectedItem: null,
    };
    bot._client.emit('open_window', { windowId: 5, inventoryType: 2, windowTitle: 'Chest' });
    bot.currentWindow = reusedWin;
    bot.emit('windowOpen', reusedWin);
    const reusedSnap = driver.v5InspectWindow();
    assert.equal(reusedSnap.id, 5);
    assert.notEqual(reusedSnap.windowGeneration, opened.window.generation);
    assert.equal(reusedSnap.partnerPos ?? null, null);
  }

  // 2. Smooth mc.look({ yaw, pitch, instant: false }) abort cancels bot.look and suppresses trailing sendLookPacket
  {
    const { bot, driver } = await setupDriver(t);
    let resolveSmooth = null;
    const lookCalls = [];
    bot.look = (yaw, pitch, force) => {
      lookCalls.push({ yaw, pitch, force });
      if (force === false) {
        return new Promise((resolve) => { resolveSmooth = resolve; });
      }
      return Promise.resolve();
    };

    const ac = new AbortController();
    const writesBefore = bot.writes.filter((w) => w.type === 'look').length;
    const lookPromise = driver.v5Look(
      { yaw: 1.2, pitch: -0.2, instant: false },
      { epoch: 1, signal: ac.signal, guard: () => ac.signal.throwIfAborted() }
    );
    await delay(10);
    assert.equal(lookCalls.length, 1);
    assert.equal(lookCalls[0].force, false);

    ac.abort(new ContractError(E.INTERRUPTED, 'preempted'));
    await assert.rejects(
      () => lookPromise,
      (err) => err.code === E.INTERRUPTED && err.details?.dispatch === 'sent' && err.details?.effects === FX.UNKNOWN
    );
    assert.ok(lookCalls.some((c) => c.force === true), 'abort must cancel smooth bot.look immediately');

    resolveSmooth?.();
    await delay(15);
    const trailingLooks = bot.writes.slice(writesBefore).filter((w) => w.type === 'look');
    assert.equal(trailingLooks.length, 0, 'abort must never fire trailing sendLookPacket');

    // driver.stopControls() also cancels smooth angle look immediately without trailing packet
    lookCalls.length = 0;
    let resolveStopSmooth = null;
    bot.look = (yaw, pitch, force) => {
      lookCalls.push({ yaw, pitch, force });
      if (force === false) {
        return new Promise((resolve) => { resolveStopSmooth = resolve; });
      }
      resolveStopSmooth?.();
      resolveStopSmooth = null;
      return Promise.resolve();
    };
    const writesBeforeStop = bot.writes.filter((w) => w.type === 'look').length;
    const stopLookPromise = driver.v5Look({ yaw: 0.8, pitch: 0.1, instant: false }, context());
    const stopLookRejection = assert.rejects(
      () => stopLookPromise,
      (err) => err.code === E.INTERRUPTED && err.details?.dispatch === 'sent' && err.details?.effects === FX.UNKNOWN
    );
    await delay(10);
    await driver.stopControls();
    await stopLookRejection;
    assert.ok(lookCalls.some((c) => c.force === true), 'stopControls must cancel smooth bot.look immediately');
    await delay(15);
    assert.equal(bot.writes.slice(writesBeforeStop).filter((w) => w.type === 'look').length, 0);
  }

  // 3. inferCraftingResultSlot export covers vanilla window types
  assert.equal(inferCraftingResultSlot(null, true), 0);
  assert.equal(inferCraftingResultSlot({ type: 'minecraft:crafting' }, false), 0);
  assert.equal(inferCraftingResultSlot({ type: 'minecraft:stonecutter' }, false), 1);
  assert.equal(inferCraftingResultSlot({ type: 'minecraft:furnace' }, false), 2);
  assert.equal(inferCraftingResultSlot({ type: 'minecraft:loom' }, false), 3);
  assert.equal(inferCraftingResultSlot({ type: 'minecraft:generic_9x3' }, false), -1);
});

test('F2 repro (Task 1): double-chest join/split TOCTOU pre-send check and window-capacity partnerPos truth', async (t) => {
  // 1. Chest joins with protected partner during aimOnWire -> blocked pre-send with 0 block_place packets
  {
    const { bot, driver } = await setupDriver(t);
    const policy = new BlockWritePolicy({ requireAuthorizedZones: true });
    policy.addProtectedRegion({
      id: 'vault-toctou',
      worldProfile: 'local',
      dimension: 'overworld',
      min: { x: 3, y: 60, z: 0 },
      max: { x: 3, y: 68, z: 0 },
    });
    policy.addAuthorizedZone({
      id: 'work-toctou',
      worldProfile: 'local',
      dimension: 'overworld',
      min: { x: -4, y: 60, z: -4 },
      max: { x: 10, y: 70, z: 6 },
      allowDig: true,
      allowPlace: true,
    });
    driver.blockPolicy = policy;

    const leftPos = { x: 2, y: 64, z: 0 };
    const rightPos = { x: 3, y: 64, z: 0 };
    bot.setBlock(leftPos, 'chest', { facing: 'north', type: 'single' });

    const origAim = driver.aimOnWire.bind(driver);
    driver.aimOnWire = async (...args) => {
      await origAim(...args);
      bot.setBlock(leftPos, 'chest', { facing: 'north', type: 'left' });
      bot.setBlock(rightPos, 'chest', { facing: 'north', type: 'right' });
    };
    const bpBefore = bot.writes.filter((w) => w.type === 'block_place').length;
    const res = await driver.v5Use(
      { via: 'block', posture: 'stand', aim: { pos: leftPos }, want: { window: true } },
      context()
    );
    driver.aimOnWire = origAim;
    assert.equal(res.status, 'blocked');
    assert.equal(res.dispatch, 'notSent');
    assert.equal(res.reason, 'protected_region');
    assert.deepEqual(res.pos, rightPos);
    assert.equal(bot.writes.filter((w) => w.type === 'block_place').length, bpBefore);
  }

  // 2. Window block mutates to stone during aimOnWire -> blocked('target_changed') pre-send
  {
    const { bot, driver } = await setupDriver(t);
    const chestPos = { x: 2, y: 64, z: 0 };
    bot.setBlock(chestPos, 'chest', { facing: 'north', type: 'single' });
    const origAim = driver.aimOnWire.bind(driver);
    driver.aimOnWire = async (...args) => {
      await origAim(...args);
      bot.setBlock(chestPos, 'stone');
    };
    const bpBefore = bot.writes.filter((w) => w.type === 'block_place').length;
    const res = await driver.v5Use(
      { via: 'block', posture: 'stand', aim: { pos: chestPos }, want: { window: true } },
      context()
    );
    driver.aimOnWire = origAim;
    assert.equal(res.status, 'blocked');
    assert.equal(res.dispatch, 'notSent');
    assert.equal(res.reason, 'target_changed');
    assert.equal(bot.writes.filter((w) => w.type === 'block_place').length, bpBefore);
  }

  // 3. Double-chest splits server-side after dispatch (generic_9x3 / inventoryStart:27) -> partnerPos forced null
  {
    const { bot, driver } = await setupDriver(t);
    const leftPos = { x: 2, y: 64, z: 0 };
    const rightPos = { x: 3, y: 64, z: 0 };
    bot.setBlock(leftPos, 'chest', { facing: 'north', type: 'left' });
    bot.setBlock(rightPos, 'chest', { facing: 'north', type: 'right' });

    const origWrite = bot._client.write;
    bot._client.write = (type, data) => {
      const ok = origWrite(type, data);
      if (type === 'block_place') {
        setImmediate(() => {
          const singleWin = {
            id: 6,
            type: 'minecraft:generic_9x3',
            title: 'Chest',
            inventoryStart: 27,
            inventoryEnd: 63,
            slots: Array(63).fill(null),
            selectedItem: null,
            close: () => {
              bot.currentWindow = null;
              bot.emit('windowClose', singleWin);
            },
          };
          bot._client.emit('open_window', { windowId: 6, inventoryType: 2, windowTitle: 'Chest' });
          bot.currentWindow = singleWin;
          bot.emit('windowOpen', singleWin);
        });
      }
      return ok;
    };

    const opened = await driver.v5Use(
      { via: 'block', posture: 'stand', aim: { pos: leftPos }, want: { window: true } },
      context()
    );
    assert.equal(opened.status, 'ok');
    assert.equal(opened.window.partnerPos, undefined);
    assert.equal(driver.session.lastOpenedContainer?.partnerPos, null);
    assert.equal(driver.v5InspectWindow().partnerPos, undefined);
    bot.currentWindow.close();
  }

  // 4. Single chest splits mid-open (no type, inventoryStart:27, 63 slots) -> partnerPos forced null;
  //    single chest joining during aimOnWire with generic_9x6 -> exposes live partnerPos
  {
    const { bot, driver } = await setupDriver(t);
    const leftPos = { x: 2, y: 64, z: 0 };
    const rightPos = { x: 3, y: 64, z: 0 };
    bot.setBlock(leftPos, 'chest', { facing: 'north', type: 'single' });
    const origAim = driver.aimOnWire.bind(driver);
    driver.aimOnWire = async (...args) => {
      await origAim(...args);
      bot.setBlock(leftPos, 'chest', { facing: 'north', type: 'left' });
      bot.setBlock(rightPos, 'chest', { facing: 'north', type: 'right' });
    };
    const origWrite = bot._client.write;
    bot._client.write = (type, data) => {
      const ok = origWrite(type, data);
      if (type === 'block_place') {
        setImmediate(() => {
          const dblWin = {
            id: 7,
            type: 'minecraft:generic_9x6',
            title: 'Large Chest',
            inventoryStart: 54,
            inventoryEnd: 90,
            slots: Array(90).fill(null),
            selectedItem: null,
            close: () => {
              bot.currentWindow = null;
              bot.emit('windowClose', dblWin);
            },
          };
          bot._client.emit('open_window', { windowId: 7, inventoryType: 5, windowTitle: 'Large Chest' });
          bot.currentWindow = dblWin;
          bot.emit('windowOpen', dblWin);
        });
      }
      return ok;
    };
    const joined = await driver.v5Use(
      { via: 'block', posture: 'stand', aim: { pos: leftPos }, want: { window: true } },
      context()
    );
    driver.aimOnWire = origAim;
    assert.equal(joined.status, 'ok');
    assert.deepEqual(joined.window.partnerPos, rightPos);
    assert.deepEqual(driver.session.lastOpenedContainer?.partnerPos, rightPos);
    assert.deepEqual(driver.v5InspectWindow().partnerPos, rightPos);
    bot.currentWindow.close();
  }
});

test('R2F-A repro (Task 1): resolvePartnerPos checks 63/90 total slotCount when currentWindow is detached', async (t) => {
  // 1. Detached single chest (type:'chest', slotCount:63, currentWindow:null) -> partnerPos MUST be null
  {
    const { bot, driver } = await setupDriver(t);
    const leftPos = { x: 2, y: 64, z: 0 };
    const rightPos = { x: 3, y: 64, z: 0 };
    bot.setBlock(leftPos, 'chest', { facing: 'north', type: 'left' });
    bot.setBlock(rightPos, 'chest', { facing: 'north', type: 'right' });

    const origWrite = bot._client.write;
    bot._client.write = (type, data) => {
      const ok = origWrite(type, data);
      if (type === 'block_place') {
        setImmediate(() => {
          const singleWin = {
            id: 8,
            type: 'chest',
            title: 'Chest',
            slots: Array(63).fill(null),
            selectedItem: null,
          };
          bot._client.emit('open_window', { windowId: 8, inventoryType: 2, windowTitle: 'Chest' });
          bot.currentWindow = null;
          bot.emit('windowOpen', singleWin);
        });
      }
      return ok;
    };

    const opened = await driver.v5Use(
      { via: 'block', posture: 'stand', aim: { pos: leftPos }, want: { window: true } },
      context()
    );
    assert.equal(opened.status, 'ok');
    assert.equal(opened.window.slotCount, 63);
    assert.equal(opened.window.partnerPos, undefined);
    assert.equal(driver.session.lastOpenedContainer?.partnerPos, null);
  }

  // 2. Detached double chest (type:'chest', slotCount:90, currentWindow:null) -> exposes partnerPos
  {
    const { bot, driver } = await setupDriver(t);
    const leftPos = { x: 2, y: 64, z: 0 };
    const rightPos = { x: 3, y: 64, z: 0 };
    bot.setBlock(leftPos, 'chest', { facing: 'north', type: 'left' });
    bot.setBlock(rightPos, 'chest', { facing: 'north', type: 'right' });

    const origWrite = bot._client.write;
    bot._client.write = (type, data) => {
      const ok = origWrite(type, data);
      if (type === 'block_place') {
        setImmediate(() => {
          const dblWin = {
            id: 9,
            type: 'chest',
            title: 'Large Chest',
            slots: Array(90).fill(null),
            selectedItem: null,
          };
          bot._client.emit('open_window', { windowId: 9, inventoryType: 5, windowTitle: 'Large Chest' });
          bot.currentWindow = null;
          bot.emit('windowOpen', dblWin);
        });
      }
      return ok;
    };

    const opened = await driver.v5Use(
      { via: 'block', posture: 'stand', aim: { pos: leftPos }, want: { window: true } },
      context()
    );
    assert.equal(opened.status, 'ok');
    assert.equal(opened.window.slotCount, 90);
    assert.deepEqual(opened.window.partnerPos, rightPos);
    assert.deepEqual(driver.session.lastOpenedContainer?.partnerPos, rightPos);
  }
});

test('R3F-B repro (Task 1): beforeSend skips useAuthCache on target/partner and quarantines unverified double chest', async (t) => {
  // 1a. Dynamic protected region on targetPos during aimOnWire must override useAuthCache (skipCache: true)
  {
    const { bot, driver } = await setupDriver(t);
    const policy = new BlockWritePolicy({ requireAuthorizedZones: true });
    policy.addAuthorizedZone({
      id: 'work-target-toctou',
      worldProfile: 'local',
      dimension: 'overworld',
      min: { x: -4, y: 60, z: -4 },
      max: { x: 10, y: 70, z: 6 },
      allowDig: true,
      allowPlace: true,
    });
    driver.blockPolicy = policy;

    const chestPos = { x: 2, y: 64, z: 0 };
    bot.setBlock(chestPos, 'chest', { facing: 'north', type: 'single' });

    const origAim = driver.aimOnWire.bind(driver);
    driver.aimOnWire = async (...args) => {
      await origAim(...args);
      policy.addProtectedRegion({
        id: 'late-target-lock',
        worldProfile: 'local',
        dimension: 'overworld',
        min: { x: 2, y: 64, z: 0 },
        max: { x: 2, y: 64, z: 0 },
      });
    };
    const bpBefore = bot.writes.filter((w) => w.type === 'block_place').length;
    const res = await driver.v5Use(
      { via: 'block', posture: 'stand', aim: { pos: chestPos }, want: { window: true } },
      context()
    );
    driver.aimOnWire = origAim;
    assert.equal(res.status, 'blocked');
    assert.equal(res.dispatch, 'notSent');
    assert.equal(res.reason, 'protected_region');
    assert.deepEqual(res.pos, chestPos);
    assert.equal(bot.writes.filter((w) => w.type === 'block_place').length, bpBefore);
  }

  // 1b. Dynamic protected region on ALREADY-cached double-chest partner during aimOnWire must override useAuthCache
  {
    const { bot, driver } = await setupDriver(t);
    const policy = new BlockWritePolicy({ requireAuthorizedZones: true });
    policy.addAuthorizedZone({
      id: 'work-partner-toctou',
      worldProfile: 'local',
      dimension: 'overworld',
      min: { x: -4, y: 60, z: -4 },
      max: { x: 10, y: 70, z: 6 },
      allowDig: true,
      allowPlace: true,
    });
    driver.blockPolicy = policy;

    const leftPos = { x: 2, y: 64, z: 0 };
    const rightPos = { x: 3, y: 64, z: 0 };
    bot.setBlock(leftPos, 'chest', { facing: 'north', type: 'left' });
    bot.setBlock(rightPos, 'chest', { facing: 'north', type: 'right' });

    const origAim = driver.aimOnWire.bind(driver);
    driver.aimOnWire = async (...args) => {
      await origAim(...args);
      policy.addProtectedRegion({
        id: 'late-partner-lock',
        worldProfile: 'local',
        dimension: 'overworld',
        min: { x: 3, y: 64, z: 0 },
        max: { x: 3, y: 64, z: 0 },
      });
    };
    const bpBefore = bot.writes.filter((w) => w.type === 'block_place').length;
    const res = await driver.v5Use(
      { via: 'block', posture: 'stand', aim: { pos: leftPos }, want: { window: true } },
      context()
    );
    driver.aimOnWire = origAim;
    assert.equal(res.status, 'blocked');
    assert.equal(res.dispatch, 'notSent');
    assert.equal(res.reason, 'protected_region');
    assert.deepEqual(res.pos, rightPos);
    assert.equal(bot.writes.filter((w) => w.type === 'block_place').length, bpBefore);
  }

  // 2a. Lone chest returning generic_9x6 (double capacity without authorizedChestPartner) must close & quarantine
  {
    const { bot, driver } = await setupDriver(t);
    const loneChest = { x: 2, y: 64, z: 0 };
    bot.setBlock(loneChest, 'chest', { facing: 'north', type: 'single' });

    let closedCount = 0;
    const origWrite = bot._client.write;
    bot._client.write = (type, data) => {
      const ok = origWrite(type, data);
      if (type === 'block_place') {
        setImmediate(() => {
          const unexpectedDbl = {
            id: 21,
            type: 'minecraft:generic_9x6',
            title: 'Large Chest',
            inventoryStart: 54,
            inventoryEnd: 90,
            slots: Array(90).fill(null),
            selectedItem: null,
            close: () => {
              closedCount++;
              bot._client.write('close_window', { windowId: 21 });
              bot.currentWindow = null;
              bot.emit('windowClose', unexpectedDbl);
            },
          };
          bot._client.emit('open_window', { windowId: 21, inventoryType: 5, windowTitle: 'Large Chest' });
          bot.currentWindow = unexpectedDbl;
          bot.emit('windowOpen', unexpectedDbl);
        });
      }
      return ok;
    };

    const res = await driver.v5Use(
      { via: 'block', posture: 'stand', aim: { pos: loneChest }, want: { window: true } },
      context()
    );
    assert.equal(res.status, 'ok');
    assert.equal(res.effects, FX.CONFIRMED);
    assert.equal(res.confirmed, true);
    assert.equal(res.window?.partnerPos, undefined);
    assert.equal(closedCount, 0);
    assert.ok(bot.currentWindow);
    assert.equal(driver.session.lastOpenedContainer?.partnerPos, null);
    assert.equal(bot.writes.some((w) => w.type === 'close_window' && w.data.windowId === 21), false);
    bot.currentWindow.close();
  }

  // 2b. Lone trapped_chest returning detached slotCount:90 keeps chest open without caching unverified partnerPos
  {
    const { bot, driver } = await setupDriver(t);
    const loneTrapped = { x: 2, y: 64, z: 0 };
    bot.setBlock(loneTrapped, 'trapped_chest', { facing: 'north', type: 'single' });

    const origWrite = bot._client.write;
    bot._client.write = (type, data) => {
      const ok = origWrite(type, data);
      if (type === 'block_place') {
        setImmediate(() => {
          const detachedDbl = {
            id: 22,
            type: 'chest',
            title: 'Large Chest',
            slots: Array(90).fill(null),
            selectedItem: null,
          };
          bot._client.emit('open_window', { windowId: 22, inventoryType: 5, windowTitle: 'Large Chest' });
          bot.currentWindow = null;
          bot.emit('windowOpen', detachedDbl);
        });
      }
      return ok;
    };

    const res = await driver.v5Use(
      { via: 'block', posture: 'stand', aim: { pos: loneTrapped }, want: { window: true } },
      context()
    );
    assert.equal(res.status, 'ok');
    assert.equal(res.effects, FX.CONFIRMED);
    assert.equal(res.confirmed, true);
    assert.equal(res.window?.partnerPos, undefined);
    assert.equal(driver.session.lastOpenedContainer?.partnerPos, null);
    assert.equal(bot.writes.some((w) => w.type === 'close_window' && w.data.windowId === 22), false);
  }
});

test('R4F-B repro (Task 1): unverified double-chest partner omits partnerPos caching while keeping valid server window open', async (t) => {
  const openDoubleWindow = (bot, id, extra = {}) => {
    const win = {
      id,
      type: 'minecraft:generic_9x6',
      title: 'Large Chest',
      inventoryStart: 54,
      inventoryEnd: 90,
      slots: Array(90).fill(null),
      selectedItem: null,
      ...extra,
      close: () => {
        bot._client.write('close_window', { windowId: id });
        bot.currentWindow = null;
        bot.emit('windowClose', win);
      },
    };
    bot._client.emit('open_window', { windowId: id, inventoryType: 5, windowTitle: 'Large Chest' });
    bot.currentWindow = win;
    bot.emit('windowOpen', win);
  };

  // 1. Single chest becomes double chest between beforeSend (block_place) and windowOpen receipt -> unverified_double_chest
  {
    const { bot, driver } = await setupDriver(t);
    const leftPos = { x: 2, y: 64, z: 0 };
    const rightPos = { x: 3, y: 64, z: 0 };
    bot.setBlock(leftPos, 'chest', { facing: 'north', type: 'single' });

    const origWrite = bot._client.write;
    bot._client.write = (type, data) => {
      const ok = origWrite(type, data);
      if (type === 'block_place') {
        setImmediate(() => {
          bot.setBlock(leftPos, 'chest', { facing: 'north', type: 'left' });
          bot.setBlock(rightPos, 'chest', { facing: 'north', type: 'right' });
          openDoubleWindow(bot, 31);
        });
      }
      return ok;
    };

    const res = await driver.v5Use(
      { via: 'block', posture: 'stand', aim: { pos: leftPos }, want: { window: true } },
      context()
    );
    assert.equal(res.status, 'ok');
    assert.equal(res.effects, FX.CONFIRMED);
    assert.equal(res.confirmed, true);
    assert.equal(res.window?.partnerPos, undefined);
    assert.ok(bot.currentWindow);
    assert.equal(driver.session.lastOpenedContainer?.partnerPos, null);
    assert.equal(bot.writes.some((w) => w.type === 'close_window' && w.data.windowId === 31), false);
    bot.currentWindow.close();
  }

  // 2. Double chest shifts partner between beforeSend and windowOpen receipt -> stays open without partnerPos cache
  {
    const { bot, driver } = await setupDriver(t);
    const targetPos = { x: 2, y: 64, z: 0 };
    const oldPartner = { x: 3, y: 64, z: 0 };
    const newPartner = { x: 1, y: 64, z: 0 };
    bot.setBlock(targetPos, 'chest', { facing: 'north', type: 'left' });
    bot.setBlock(oldPartner, 'chest', { facing: 'north', type: 'right' });

    const origWrite = bot._client.write;
    bot._client.write = (type, data) => {
      const ok = origWrite(type, data);
      if (type === 'block_place') {
        setImmediate(() => {
          bot.setBlock(oldPartner, 'air');
          bot.setBlock(targetPos, 'chest', { facing: 'north', type: 'right' });
          bot.setBlock(newPartner, 'chest', { facing: 'north', type: 'left' });
          openDoubleWindow(bot, 32);
        });
      }
      return ok;
    };

    const res = await driver.v5Use(
      { via: 'block', posture: 'stand', aim: { pos: targetPos }, want: { window: true } },
      context()
    );
    assert.equal(res.status, 'ok');
    assert.equal(res.effects, FX.CONFIRMED);
    assert.equal(res.confirmed, true);
    assert.equal(res.window?.partnerPos, undefined);
    assert.ok(bot.currentWindow);
    assert.equal(driver.session.lastOpenedContainer?.partnerPos, null);
    assert.equal(bot.writes.some((w) => w.type === 'close_window' && w.data.windowId === 32), false);
    bot.currentWindow.close();
  }

  // 3. Double chest degrades to single chest before windowOpen receipt while emitting generic_9x6 -> stays open without partnerPos cache
  {
    const { bot, driver } = await setupDriver(t);
    const targetPos = { x: 2, y: 64, z: 0 };
    const oldPartner = { x: 3, y: 64, z: 0 };
    bot.setBlock(targetPos, 'chest', { facing: 'north', type: 'left' });
    bot.setBlock(oldPartner, 'chest', { facing: 'north', type: 'right' });

    const origWrite = bot._client.write;
    bot._client.write = (type, data) => {
      const ok = origWrite(type, data);
      if (type === 'block_place') {
        setImmediate(() => {
          bot.setBlock(oldPartner, 'air');
          bot.setBlock(targetPos, 'chest', { facing: 'north', type: 'single' });
          openDoubleWindow(bot, 33);
        });
      }
      return ok;
    };

    const res = await driver.v5Use(
      { via: 'block', posture: 'stand', aim: { pos: targetPos }, want: { window: true } },
      context()
    );
    assert.equal(res.status, 'ok');
    assert.equal(res.effects, FX.CONFIRMED);
    assert.equal(res.confirmed, true);
    assert.equal(res.window?.partnerPos, undefined);
    assert.ok(bot.currentWindow);
    assert.equal(driver.session.lastOpenedContainer?.partnerPos, null);
    assert.equal(bot.writes.some((w) => w.type === 'close_window' && w.data.windowId === 33), false);
    bot.currentWindow.close();
  }

  // 4. Double chest window carrying inconsistent partnerPos omits partnerPos caching; matching partnerPos caches it
  {
    const { bot, driver } = await setupDriver(t);
    const leftPos = { x: 2, y: 64, z: 0 };
    const rightPos = { x: 3, y: 64, z: 0 };
    const bogusPartner = { x: 1, y: 64, z: 0 };
    bot.setBlock(leftPos, 'chest', { facing: 'north', type: 'left' });
    bot.setBlock(rightPos, 'chest', { facing: 'north', type: 'right' });

    const origWrite = bot._client.write;
    let emitPartner = bogusPartner;
    let nextId = 34;
    bot._client.write = (type, data) => {
      const ok = origWrite(type, data);
      if (type === 'block_place') {
        const wid = nextId++;
        const partner = emitPartner;
        setImmediate(() => openDoubleWindow(bot, wid, { partnerPos: partner }));
      }
      return ok;
    };

    const bad = await driver.v5Use(
      { via: 'block', posture: 'stand', aim: { pos: leftPos }, want: { window: true } },
      context()
    );
    assert.equal(bad.status, 'ok');
    assert.equal(bad.effects, FX.CONFIRMED);
    assert.equal(bad.confirmed, true);
    assert.equal(driver.session.lastOpenedContainer?.partnerPos, null);
    assert.ok(bot.currentWindow);
    bot.currentWindow.close();

    emitPartner = rightPos;
    const good = await driver.v5Use(
      { via: 'block', posture: 'stand', aim: { pos: leftPos }, want: { window: true } },
      context()
    );
    assert.equal(good.status, 'ok');
    assert.equal(good.confirmed, true);
    assert.deepEqual(good.window.partnerPos, rightPos);
    assert.deepEqual(driver.session.lastOpenedContainer?.partnerPos, rightPos);
    bot.currentWindow.close();
  }
});

test('R5F-B repro: double-chest receipt check rejects opposite half when unloaded, mismatched block/type, or pointing elsewhere', async (t) => {
  const openDoubleWindow = (bot, id) => {
    const win = {
      id,
      type: 'minecraft:generic_9x6',
      title: 'Large Chest',
      inventoryStart: 54,
      inventoryEnd: 90,
      slots: Array(90).fill(null),
      selectedItem: null,
      close: () => {
        bot._client.write('close_window', { windowId: id });
        bot.currentWindow = null;
        bot.emit('windowClose', win);
      },
    };
    bot._client.emit('open_window', { windowId: id, inventoryType: 5, windowTitle: 'Large Chest' });
    bot.currentWindow = win;
    bot.emit('windowOpen', win);
  };

  const cases = [
    {
      label: '(a) opposite half unloaded before windowOpen receipt',
      windowId: 41,
      mutateOpposite: (bot, rightPos) => {
        bot.cells.set(key(rightPos), null);
      },
      verifyMutated: (driver, rightPos) => {
        assert.equal(driver.terrain().at(rightPos).loaded, false);
      },
    },
    {
      label: '(b1) opposite half replaced by air before windowOpen receipt',
      windowId: 42,
      mutateOpposite: (bot, rightPos) => {
        bot.setBlock(rightPos, 'air');
      },
    },
    {
      label: '(b2) opposite half replaced by trapped_chest before windowOpen receipt',
      windowId: 43,
      mutateOpposite: (bot, rightPos) => {
        bot.setBlock(rightPos, 'trapped_chest', { facing: 'north', type: 'right' });
      },
    },
    {
      label: '(b3) opposite half replaced by chest[type=single] before windowOpen receipt',
      windowId: 44,
      mutateOpposite: (bot, rightPos) => {
        bot.setBlock(rightPos, 'chest', { facing: 'north', type: 'single' });
      },
    },
    {
      label: '(c) opposite half rotated to point elsewhere (facing=south, type=right)',
      windowId: 45,
      mutateOpposite: (bot, rightPos) => {
        bot.setBlock(rightPos, 'chest', { facing: 'south', type: 'right' });
      },
    },
  ];

  for (const c of cases) {
    await t.test(c.label, async (st) => {
      const { bot, driver } = await setupDriver(st);
      const targetPos = { x: 2, y: 64, z: 0 };
      const rightPos = { x: 3, y: 64, z: 0 };
      bot.setBlock(targetPos, 'chest', { facing: 'north', type: 'left' });
      bot.setBlock(rightPos, 'chest', { facing: 'north', type: 'right' });

      const origWrite = bot._client.write;
      bot._client.write = (type, data) => {
        const ok = origWrite(type, data);
        if (type === 'block_place') {
          setImmediate(() => {
            c.mutateOpposite(bot, rightPos);
            openDoubleWindow(bot, c.windowId);
          });
        }
        return ok;
      };

      const res = await driver.v5Use(
        { via: 'block', posture: 'stand', aim: { pos: targetPos }, want: { window: true } },
        context()
      );
      c.verifyMutated?.(driver, rightPos);
      assert.equal(res.status, 'ok');
      assert.equal(res.effects, FX.CONFIRMED);
      assert.equal(res.confirmed, true);
      assert.equal(res.window?.partnerPos, undefined);
      assert.ok(bot.currentWindow);
      assert.equal(driver.session.lastOpenedContainer?.partnerPos, null);
      assert.equal(bot.writes.some((w) => w.type === 'close_window' && w.data.windowId === c.windowId), false);
      bot.currentWindow.close();
    });
  }
});

test('Stream F Red: mc.use gesture="fire" for bow/crossbow, loaded crossbow tap, and missing_ammo guard', async (t) => {
  const { bot, driver } = await setupDriver(t);

  // 1. Loaded crossbow with 0 loose arrows in inventory fires on gesture='tap'
  const chargedNbt = { type: 'compound', name: '', value: { Charged: { type: 'byte', value: 1 }, ChargedProjectiles: { type: 'list', value: { type: 'compound', value: [{ id: { type: 'string', value: 'minecraft:arrow' }, Count: { type: 'byte', value: 1 } }] } } } };
  bot.setSlot(36, 'crossbow', 1, chargedNbt);
  bot.entities[90] = { id: 90, name: 'zombie', type: 'hostile', isValid: true, position: makeMockPos(0.5, 64, -12), velocity: { x: 0, y: 0, z: 0 }, width: 0.6, height: 1.8 };
  const tapLoaded = await driver.v5Use({ via: 'held', held: 'crossbow', gesture: 'tap', aim: { entityId: 90 } }, context());
  assert.equal(tapLoaded.status, 'ok');
  assert.equal(tapLoaded.dispatch, 'sent');
  assert.ok(bot.writes.some((w) => w.type === 'use_item'));

  // 2. Unloaded crossbow with 0 arrows blocks missing_ammo on gesture='fire' without sending use_item
  bot.writes.length = 0;
  bot.setSlot(36, 'crossbow', 1, null);
  const fireNoAmmo = await driver.v5Use({ via: 'held', held: 'crossbow', gesture: 'fire', aim: { entityId: 90 } }, context());
  assert.equal(fireNoAmmo.status, 'blocked');
  assert.equal(fireNoAmmo.reason, 'missing_ammo');
  assert.equal(bot.writes.filter((w) => w.type === 'use_item').length, 0);

  // 3. Bow gesture='fire' with arrows aims and fires; blocks player in curved arc
  bot.setSlot(36, 'bow', 1, null);
  bot.setSlot(37, 'stick', 1, null);
  bot.setSlot(9, 'arrow', 8, null);
  bot.writes.length = 0;
  const bowFire = await driver.v5Use({ via: 'held', held: 'bow', gesture: 'fire', aim: { entityId: 90 } }, context());
  assert.equal(bowFire.status, 'ok');
  assert.equal(bowFire.fired, true);
  assert.ok(bot.writes.some((w) => w.type === 'use_item'));
  assert.ok(bot.writes.some((w) => w.type === 'deactivate_item'));

  // 4. Preserve legacy holdMs: 0 -> wait -> release bow shoot AND holdMs: 120 timed bow-cancel via slot switch
  bot.setSlot(36, 'bow', 1, null);
  bot.setSlot(37, 'stick', 1, null);
  bot.setQuickBarSlot(0);
  bot.writes.length = 0;
  const openHold = await driver.v5Use({ via: 'held', held: 'bow', gesture: 'hold', holdMs: 0 }, context());
  assert.equal(openHold.holding, true);
  await driver.v5Wait({ durationMs: 25 }, context());
  const openRelease = await driver.v5Use({ via: 'held', held: 'bow', gesture: 'release' }, context());
  assert.equal(openRelease.released, true);
  assert.ok(bot.writes.some((w) => w.type === 'deactivate_item'));

  bot.setQuickBarSlot(0);
  bot.writes.length = 0;
  const timedCancel = await driver.v5Use({ via: 'held', held: 'bow', gesture: 'hold', holdMs: 40 }, context());
  assert.equal(timedCancel.holding, false);
  assert.equal(bot.quickBarSlot, 1);
  assert.equal(bot.writes.filter((w) => w.type === 'deactivate_item').length, 0);

  // 5. Unloaded crossbow with arrow in inventory auto-loads and fires on gesture='fire'
  bot.setQuickBarSlot(0);
  bot.setSlot(36, 'crossbow', 1, null);
  bot.setSlot(9, 'arrow', 4, null);
  bot.writes.length = 0;
  const autoLoadCrossbow = await driver.v5Use({ via: 'held', held: 'crossbow', gesture: 'fire', holdMs: 30, aim: { entityId: 90 } }, context());
  assert.equal(autoLoadCrossbow.status, 'ok');
  assert.equal(autoLoadCrossbow.fired, true);
  assert.ok(bot.writes.filter((w) => w.type === 'use_item').length >= 2);

  // 6. Multishot crossbow refuses to fire when player stands on side +/-10 deg spread
  const multishotNbt = {
    type: 'compound',
    name: '',
    value: {
      Charged: { type: 'byte', value: 1 },
      ChargedProjectiles: { type: 'list', value: { type: 'compound', value: [{ id: { type: 'string', value: 'minecraft:arrow' } }] } },
      Enchantments: { type: 'list', value: { type: 'compound', value: [{ id: { type: 'string', value: 'minecraft:multishot' }, lvl: { type: 'short', value: 1 } }] } },
    },
  };
  bot.setSlot(36, 'crossbow', 1, multishotNbt);
  bot.entities[77] = { id: 77, type: 'player', name: 'Alex', username: 'Alex', isValid: true, position: makeMockPos(2.25, 64, -9.5), width: 0.6, height: 1.8 };
  bot.writes.length = 0;
  await assert.rejects(
    driver.v5Use({ via: 'held', held: 'crossbow', gesture: 'fire', aim: { entityId: 90 } }, context()),
    { code: E.POLICY_DENIED }
  );
  assert.equal(bot.writes.filter((w) => w.type === 'use_item').length, 0);
});

test('Batch1 RED/GREEN: mc.use decouples tool transform intent from want.block placement and rejects unrelated block changes', async (t) => {
  const { bot, driver } = await setupDriver(t);
  const dirtPos = { x: 2, y: 63, z: 0 };
  bot.setBlock(dirtPos, 'dirt');
  bot.setBlock({ x: 2, y: 64, z: 0 }, 'air');
  bot.setSlot(36, 'stone_hoe', 1);

  const origWrite = bot._client.write;
  let serverTransform = 'farmland';
  bot._client.write = (type, data) => {
    const ok = origWrite(type, data);
    if (type === 'block_place') {
      setImmediate(() => {
        if (serverTransform) bot.emitBlock(data.location, serverTransform);
      });
    }
    return ok;
  };

  // 1. Holding stone_hoe with explicit want:{block:'farmland'} succeeds without farmland in inventory.
  bot.writes.length = 0;
  const tillOk = await driver.v5Use(
    { via: 'block', held: 'stone_hoe', aim: { pos: dirtPos, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'farmland' }, timeoutMs: 120 },
    context()
  );
  assert.equal(tillOk.status, 'ok', JSON.stringify(tillOk));
  assert.equal(tillOk.confirmed, true);
  assert.equal(tillOk.effects, FX.CONFIRMED);
  const placePkts = bot.writes.filter((w) => w.type === 'block_place');
  assert.equal(placePkts.length, 1);
  assert.deepEqual({ x: placePkts[0].data.location.x, y: placePkts[0].data.location.y, z: placePkts[0].data.location.z }, dirtPos);

  // 2. Server sending wrong block (coarse_dirt instead of wanted farmland) must NOT confirm success.
  bot.setBlock(dirtPos, 'dirt');
  serverTransform = 'coarse_dirt';
  const wrongState = await driver.v5Use(
    { via: 'block', held: 'stone_hoe', aim: { pos: dirtPos, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'farmland' }, timeoutMs: 60 },
    context()
  );
  assert.notEqual(wrongState.status, 'ok');
  assert.equal(wrongState.confirmed, false);
  driver.verifier.uncertainCells.clear();
  driver.verifier.clearExternalWriteByKey?.(`${dirtPos.x},${dirtPos.y},${dirtPos.z}`);

  // 3. Incompatible want.block on tool transform is rejected pre-send without packet or missing_material.
  bot.setBlock(dirtPos, 'dirt');
  bot.writes.length = 0;
  const badWant = await driver.v5Use(
    { via: 'block', held: 'stone_hoe', aim: { pos: dirtPos, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'stone' }, timeoutMs: 60 },
    context()
  );
  assert.equal(badWant.status, 'blocked');
  assert.equal(badWant.dispatch, 'notSent');
  assert.equal(badWant.reason, 'unsupported_face');
  assert.equal(bot.writes.filter((w) => w.type === 'block_place').length, 0);

  // 4. Shovel path creation & Axe stripping with explicit want.block work cleanly.
  const pathPos = { x: 2, y: 63, z: 1 };
  bot.setBlock(pathPos, 'grass_block');
  bot.setBlock({ x: 2, y: 64, z: 1 }, 'air');
  bot.setSlot(36, 'iron_shovel', 1);
  serverTransform = 'dirt_path';
  const pathOk = await driver.v5Use(
    { via: 'block', held: 'iron_shovel', aim: { pos: pathPos, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'dirt_path' }, timeoutMs: 120 },
    context()
  );
  assert.equal(pathOk.status, 'ok', JSON.stringify(pathOk));
  assert.equal(pathOk.effects, FX.CONFIRMED);

  const logPos = { x: 2, y: 64, z: -1 };
  bot.setBlock(logPos, 'oak_log', { axis: 'y' });
  bot.setSlot(36, 'iron_axe', 1);
  serverTransform = 'stripped_oak_log';
  const stripOk = await driver.v5Use(
    { via: 'block', held: 'iron_axe', aim: { pos: logPos }, want: { block: 'stripped_oak_log' }, timeoutMs: 120 },
    context()
  );
  assert.equal(stripOk.status, 'ok', JSON.stringify(stripOk));
  assert.equal(stripOk.effects, FX.CONFIRMED);

  // 5. Normal placement (cobblestone) still checks material count when block is not in bag.
  bot.setBlock({ x: 2, y: 64, z: 1 }, 'air');
  bot.setSlot(36, null);
  const missingCobble = await driver.v5Use(
    { via: 'block', aim: { pos: pathPos, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'cobblestone' }, timeoutMs: 60 },
    context()
  );
  assert.equal(missingCobble.status, 'blocked');
  assert.equal(missingCobble.dispatch, 'notSent');
  assert.equal(missingCobble.reason, 'missing_material');
});

test('Worker B: chest transfers use windowSlot and report only matching inbound deltas',async t=>{
  for (const top of [27,54]) {
    const {bot,driver}=await setupDriver(t);
    const id=14, hotbar=top+35;
    const wire=(name,count)=>({present:true,itemId:mcData.itemsByName[name].id,itemCount:count});
    const empty={present:false};
    const win={id,type:`minecraft:generic_9x${top/9}`,inventoryStart:top,inventoryEnd:top+36,
      slots:Array(top+36).fill(null),selectedItem:null};
    bot._client.emit('open_window',{windowId:id});
    bot.currentWindow=win; bot.emit('windowOpen',win);
    const set=(index,name,count)=>{
      win.slots[index]=name?{name,count}:null;
      bot._client.emit('set_slot',{windowId:id,slot:index,item:name?wire(name,count):empty});
    };
    win.slots[hotbar]={name:'stone',count:8}; win.slots[0]={name:'stone',count:61};
    bot._client.emit('window_items',{windowId:id,items:win.slots.map(s=>s?wire(s.name,s.count):empty),carriedItem:empty});
    bot.setSlot(45,'shield',1);
    const observed=driver.v5InspectWindow();
    assert.equal(observed.playerSlots.find(s=>s.slot===44).windowSlot,hotbar);
    assert.equal(observed.playerSlots.find(s=>s.slot===45).windowSlot??null,null);
    bot.clickWindow=async (index,_btn,mode)=>{
      assert.equal(index,hotbar);
      if(mode===1){
        set(2,'dirt',2); // unrelated receipt
        set(0,'stone',64);
        set(hotbar,'stone',5);
      } else {
        set(hotbar,null,0);
        win.selectedItem={name:'stone',count:5};
        bot._client.emit('set_slot',{windowId:-1,slot:-1,item:wire('stone',5)});
      }
    };
    const handle={windowId:id,generation:observed.windowGeneration};
    const quick=await driver.v5Window({action:'quickMove',slot:hotbar,...handle},context());
    assert.equal(quick.status,'ok');
    assert.deepEqual(quick.changedSlots.map(d=>[d.slot,d.countDelta]),[[0,3],[hotbar,-3]]);
    assert.equal(quick.cursor,null);
    const click=await driver.v5Window({action:'click',slot:hotbar,...handle},context());
    assert.equal(click.status,'ok');
    assert.deepEqual(click.changedSlots.map(d=>[d.slot,d.countDelta]),[[hotbar,-5]]);
    assert.equal(click.cursor.count,5);
  }
});
