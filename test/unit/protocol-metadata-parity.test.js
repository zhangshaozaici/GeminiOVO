import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

import {
  DEFAULT_ENCHANT_WEIGHTS,
  EFFECT_CERTAINTY as FX,
  ENTITY_METADATA_1201,
  getArrowPierceLevel,
  getEntitySaddleState,
  getWolfAngerTime,
  isEntityBaby,
  maxStackSizeFor,
  resolveHarvestProducts,
  validateCapabilityArgs,
} from '../../dist/contracts/index.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { decodeSlotStack } from '../../dist/body/inventory/window-transport.js';
import { PlayerSlots, patchSmithingWindow1201 } from '../../dist/body/inventory/player-slots.js';
import { inferCraftingResultSlot, inspectWindow } from '../../dist/body/v5/window-executor.js';
import { executeControl } from '../../dist/body/v5/control-executor.js';
import { computeEffectiveSkyLight, createMineflayerDriver, extractEntityMetaFields } from '../../dist/body/mineflayer-driver.js';
import { installDig763 } from '../../dist/body/protocol/dig-763.js';
import { naturalScaffolds } from '../../dist/body/navigation/route-policy.js';
import { makeCraftPlan } from '../../dist/runner/playbooks/craft-helpers.js';

const require = createRequire(import.meta.url);
const mcData = require('minecraft-data')('1.20.1');
const Item = require('prismarine-item')('1.20.1');
const absent = Object.freeze({ present: false });

function makeMockBot() {
  const bot = new EventEmitter();
  bot._client = new EventEmitter();
  bot._client.writes = [];
  bot._client.write = (name, data) => {
    bot._client.writes.push({ name, data });
    return true;
  };
  bot.username = 'GeminiOVO';
  bot.version = '1.20.1';
  bot.registry = mcData;
  bot.game = { dimension: 'overworld', gameMode: 'survival' };
  bot.time = { timeOfDay: 6000, isDay: true };
  bot.rainState = 0;
  bot.thunderState = 0;
  bot.isRaining = false;
  bot.isSleeping = false;
  bot.health = 20;
  bot.food = 20;
  bot.oxygenLevel = 20;
  bot.quickBarSlot = 0;
  bot.entities = {};
  bot.players = {};
  bot.entity = { id: 1, position: { x: 0.5, y: 64, z: 0.5 }, yaw: 0, pitch: 0, onGround: true, eyeHeight: 1.62, effects: {} };
  bot.inventory = {
    id: 0,
    slots: Array(46).fill(null),
    emptySlotCount: () => 36,
    updateSlot: (slot, item) => { bot.inventory.slots[slot] = item; },
  };
  bot.currentWindow = null;
  bot.blockAt = () => ({ name: 'air', light: 0, skyLight: 15, biome: { name: 'plains' }, boundingBox: 'empty', solid: false });
  bot.updateHeldItem = () => {};
  bot.end = () => {};
  bot.quit = () => {};
  return bot;
}

test('item-catalog-extra stays zero-import, DEFAULT_ENCHANT_WEIGHTS is exported with curse penalties, and #88/#26/#49 catalogs are aligned', () => {
  const extraSrc = readFileSync(new URL('../../dist/contracts/item-catalog-extra.js', import.meta.url), 'utf8');
  assert.doesNotMatch(extraSrc, /\bimport\b|\brequire\s*\(/);

  assert.ok(DEFAULT_ENCHANT_WEIGHTS.protection > 0);
  assert.ok(DEFAULT_ENCHANT_WEIGHTS.mending > 0);
  assert.ok(DEFAULT_ENCHANT_WEIGHTS.binding_curse < 0);
  assert.ok(DEFAULT_ENCHANT_WEIGHTS.vanishing_curse < 0);

  assert.equal(maxStackSizeFor('diamond_pickaxe'), 1);
  assert.equal(maxStackSizeFor('ender_pearl'), 16);
  assert.equal(maxStackSizeFor('oak_sign'), 16);
  assert.equal(maxStackSizeFor('cobblestone'), 64);

  assert.ok(resolveHarvestProducts('netherite_scrap').includes('ancient_debris'));
  assert.ok(resolveHarvestProducts('gold').includes('gold_nugget'));

  for (const b of ['mangrove_planks', 'cherry_planks', 'bamboo_planks', 'crimson_planks', 'warped_planks', 'soul_soil', 'nether_bricks', 'calcite']) {
    assert.ok(naturalScaffolds.includes(b), `missing naturalScaffold: ${b}`);
  }

  const smokerPlan = makeCraftPlan('smoker', 1, { furnace: 1, crimson_stem: 4 }, { table: true });
  assert.ok(Array.isArray(smokerPlan.steps) && smokerPlan.steps.length === 1);
  const badLogPlan = makeCraftPlan('smoker', 1, { furnace: 1, crimson_log: 4 }, { table: true });
  assert.equal(badLogPlan.steps, undefined);
});

test('FakeBodyAdapter and real decodeSlotStack agree on stackSize field (#75)', () => {
  const fake = new FakeBodyAdapter({
    inventory: { ender_pearl: 16, diamond_pickaxe: 1, cobblestone: 64 },
  });
  const snap = fake.slotSnapshot();
  const pearlSlot = snap.slots.find((s) => s?.name === 'ender_pearl');
  const pickSlot = snap.slots.find((s) => s?.name === 'diamond_pickaxe');
  assert.equal(pearlSlot.stackSize, 16);
  assert.equal(pearlSlot.maxStackSize, undefined);
  assert.equal(pickSlot.stackSize, 1);

  const wirePearl = { present: true, itemId: mcData.itemsByName.ender_pearl.id, itemCount: 16 };
  const bot = { registry: mcData, Item };
  const decoded = decodeSlotStack(bot, wirePearl);
  assert.equal(decoded.stackSize, 16);
  assert.equal(decoded.maxStackSize, undefined);
});

test('patchSmithingWindow1201 upgrades 39-slot smithing window to MC 1.20.1 40-slot layout (#74)', () => {
  const smithingWin = {
    id: 7,
    type: 'minecraft:smithing',
    slots: Array(39).fill(null),
    inventoryStart: 3,
    inventoryEnd: 39,
    hotbarStart: 30,
    craftingResultSlot: 2,
  };
  assert.equal(patchSmithingWindow1201(smithingWin), true);
  assert.equal(smithingWin.slots.length, 40);
  assert.equal(smithingWin.inventoryStart, 4);
  assert.equal(smithingWin.inventoryEnd, 40);
  assert.equal(smithingWin.hotbarStart, 31);
  assert.equal(smithingWin.craftingResultSlot, 3);
  assert.equal(inferCraftingResultSlot(smithingWin, false), 3);

  const ledger = new PlayerSlots();
  ledger.open(7);
  ledger.bindWindow(smithingWin);
  const items = Array.from({ length: 40 }, () => absent);
  items[4] = { present: true, itemId: mcData.itemsByName.netherite_ingot.id, itemCount: 2 };
  const res = ledger.apply({ registry: mcData, currentWindow: smithingWin }, { windowId: 7, items }, true);
  assert.equal(res.inventory, true);
  assert.equal(ledger.item(9)?.name, 'netherite_ingot');
  assert.equal(ledger.item(9)?.count, 2);
});

test('extractEntityMetaFields normalizes MC 1.20.1 entity metadata (#52, #54, B-1, B-2, #78)', () => {
  const babyPiglin = extractEntityMetaFields({
    name: 'piglin',
    metadata: Object.assign([], { 15: 0x04, 17: true }),
    equipment: [null, { name: 'gold_ingot' }],
  });
  assert.deepEqual(babyPiglin, { isBaby: true, aggressive: true, offhand: 'gold_ingot' });
  // Piglin index 16 is immune_to_zombification, NOT baby
  assert.equal(isEntityBaby({ name: 'piglin', metadata: { 16: true } }), false);

  const ghast = extractEntityMetaFields({ name: 'ghast', metadata: Object.assign([], { 16: true }) });
  assert.equal(ghast.ghastCharging, true);

  // Arrow pierce_level is index 9; index 10 is effect_color
  const arrow = extractEntityMetaFields({ name: 'arrow', metadata: Object.assign([], { 9: 3 }) });
  assert.equal(arrow.pierceLevel, 3);
  assert.equal(getArrowPierceLevel({ name: 'arrow', metadata: { 10: 0x385dc6 } }), 0);
  assert.equal(getArrowPierceLevel({ name: 'spectral_arrow', metadata: { 9: 2 } }), 2);

  const pillager = extractEntityMetaFields({
    name: 'pillager',
    equipment: [{ name: 'crossbow', enchants: [{ name: 'minecraft:piercing', lvl: 2 }] }],
  });
  assert.equal(pillager.pierceLevel, 2);

  // Wolf remaining_anger_time is index 21; index 20 is collar_color
  const wolf = extractEntityMetaFields({
    name: 'wolf',
    metadata: Object.assign([], { 17: 0x04, 18: 'owner-uuid-123', 21: 400 }),
  });
  assert.equal(wolf.tamed, true);
  assert.equal(wolf.ownerUUID, 'owner-uuid-123');
  assert.equal(wolf.aggressive, true);
  assert.equal(getWolfAngerTime({ name: 'wolf', metadata: { 20: 14 } }), 0);
  assert.equal(extractEntityMetaFields({ name: 'wolf', metadata: Object.assign([], { 20: 14 }) }).aggressive, undefined);

  // Pig saddle is index 17 (16 is baby); strider saddle is index 19 (18 is suffocating)
  assert.equal(extractEntityMetaFields({ name: 'pig', metadata: Object.assign([], { 16: true }) }).saddled, undefined);
  assert.equal(extractEntityMetaFields({ name: 'pig', metadata: Object.assign([], { 16: true }) }).isBaby, true);
  assert.equal(extractEntityMetaFields({ name: 'pig', metadata: Object.assign([], { 17: true }) }).saddled, true);
  assert.equal(extractEntityMetaFields({ name: 'strider', metadata: Object.assign([], { 18: true }) }).saddled, undefined);
  assert.equal(extractEntityMetaFields({ name: 'strider', metadata: Object.assign([], { 19: true }) }).saddled, true);
  assert.equal(getEntitySaddleState({ name: 'strider', metadata: { 19: false } }), false);

  const villager = extractEntityMetaFields({
    name: 'villager',
    metadata: Object.assign([], { 18: { villagerProfession: 0, level: 1 } }),
  });
  assert.equal(villager.villagerProfession, 0);
  assert.equal(villager.villagerLevel, 1);
});

test('ENTITY_METADATA_1201 matches minecraft-data 1.20.1 ground truth and stays zero-import', () => {
  const metaSrc = readFileSync(new URL('../../dist/contracts/entity-metadata-1201.js', import.meta.url), 'utf8');
  const foodSrc = readFileSync(new URL('../../dist/contracts/food-catalog.js', import.meta.url), 'utf8');
  const itemCatSrc = readFileSync(new URL('../../dist/contracts/item-catalog.js', import.meta.url), 'utf8');
  assert.doesNotMatch(metaSrc, /\bimport\b|\brequire\s*\(/);
  assert.doesNotMatch(foodSrc, /\bimport\b|\brequire\s*\(/);
  assert.doesNotMatch(itemCatSrc, /\bimport\b|\brequire\s*\(/);

  const entityEntries = [
    ['pig', ENTITY_METADATA_1201.pig],
    ['strider', ENTITY_METADATA_1201.strider],
    ['arrow', ENTITY_METADATA_1201.arrow],
    ['spectral_arrow', ENTITY_METADATA_1201.spectral_arrow],
    ['wolf', ENTITY_METADATA_1201.wolf],
    ['cat', ENTITY_METADATA_1201.cat],
    ['parrot', ENTITY_METADATA_1201.parrot],
    ['horse', ENTITY_METADATA_1201.horse],
    ['donkey', ENTITY_METADATA_1201.donkey],
    ['mule', ENTITY_METADATA_1201.mule],
    ['llama', ENTITY_METADATA_1201.llama],
    ['trader_llama', ENTITY_METADATA_1201.trader_llama],
    ['camel', ENTITY_METADATA_1201.camel],
    ['bee', ENTITY_METADATA_1201.bee],
    ['ghast', ENTITY_METADATA_1201.ghast],
    ['villager', ENTITY_METADATA_1201.villager],
    ['area_effect_cloud', ENTITY_METADATA_1201.area_effect_cloud],
    ['piglin', ENTITY_METADATA_1201.piglin],
    ['creeper', ENTITY_METADATA_1201.creeper],
    ['enderman', ENTITY_METADATA_1201.enderman],
    ['pillager', ENTITY_METADATA_1201.pillager],
    ['witch', ENTITY_METADATA_1201.witch],
    ['slime', ENTITY_METADATA_1201.slime],
    ['magma_cube', ENTITY_METADATA_1201.magma_cube],
    ['fox', ENTITY_METADATA_1201.fox],
    ['player', ENTITY_METADATA_1201.player],
    ['item', ENTITY_METADATA_1201.item],
  ];
  for (const [entName, fields] of entityEntries) {
    const keys = mcData.entitiesByName[entName]?.metadataKeys;
    assert.ok(Array.isArray(keys), `missing mcData metadataKeys for ${entName}`);
    for (const [field, idx] of Object.entries(fields)) {
      assert.equal(keys[idx], field, `${entName}.metadata[${idx}] expected "${field}", got "${keys[idx]}"`);
    }
  }
  assert.equal(maxStackSizeFor('writable_book'), 1);
  assert.equal(maxStackSizeFor('written_book'), 16);
  assert.equal(maxStackSizeFor('compass'), 64);
  assert.equal(maxStackSizeFor('recovery_compass'), 64);
  assert.equal(maxStackSizeFor('clock'), 64);
});

test('computeEffectiveSkyLight accounts for timeOfDay, weather, and dimension (#105)', () => {
  assert.equal(computeEffectiveSkyLight(15, 6000, 'clear', 'overworld'), 15);
  assert.equal(computeEffectiveSkyLight(15, 6000, 'rain', 'overworld'), 14);
  assert.equal(computeEffectiveSkyLight(15, 6000, 'thunder', 'overworld'), 13);
  assert.equal(computeEffectiveSkyLight(15, 18000, 'clear', 'overworld'), 4);
  assert.equal(computeEffectiveSkyLight(15, 18000, 'thunder', 'overworld'), 2);
  assert.equal(computeEffectiveSkyLight(15, 6000, 'clear', 'the_nether'), 0);
  assert.equal(computeEffectiveSkyLight(15, 6000, 'clear', 'the_end'), 0);
});

test('validateCapabilityArgs and executeControl support action: "wake" (#107)', async () => {
  const validated = validateCapabilityArgs('mc.control', { action: 'wake' });
  assert.equal(validated.action, 'wake');

  const bot = makeMockBot();
  bot.isSleeping = true;
  let wokeCalled = false;
  bot.wake = async () => {
    wokeCalled = true;
    bot.isSleeping = false;
    bot.emit('wake');
  };
  const fakeDriver = {
    operation: async (_ctx, fn) => fn({
      bot,
      signal: new AbortController().signal,
      guard: () => {},
      wait: (p) => p,
      markDispatched: () => {},
      markFirstInput: () => {},
      mutationRecord: { markInput: () => {} },
    }),
  };
  const receipt = await executeControl(fakeDriver, validated, {});
  assert.equal(wokeCalled, true);
  assert.equal(receipt.status, 'ok');
  assert.equal(receipt.woke, true);
  assert.equal(receipt.effects, FX.CONFIRMED);
});

test('MineflayerDriver tracks set_cooldown, entity_status(30), respawnAnchorWorks, and atomically clears currentWindow on respawn (#2, #56, #69, #100)', async () => {
  const bot = makeMockBot();
  const driver = createMineflayerDriver(
    { name: 'local', host: '127.0.0.1', port: 25565, version: '1.20.1', username: 'GeminiOVO', auth: 'offline' },
    { createBotImpl: () => bot, resolveEndpoint: async () => ({ host: '127.0.0.1', port: 25565 }), loadPathfinder: () => {} }
  );
  const connectP = driver.connect();
  bot._client.emit('login', { dimension: 'overworld' });
  bot.emit('spawn');
  bot._client.emit('window_items', { windowId: 0, items: Array(46).fill(absent) });
  await connectP;

  assert.equal(driver.respawnAnchorWorks(), false);
  bot.game.dimension = 'the_nether';
  assert.equal(driver.respawnAnchorWorks(), true);

  // Shield break entity_status(30) -> 5s cooldown
  bot._client.emit('entity_status', { entityId: 1, entityStatus: 30 });
  assert.ok(driver.itemCooldownRemainingMs('shield') >= 4500);

  // Ender pearl set_cooldown -> 20 ticks = 1000ms
  bot._client.emit('set_cooldown', { itemID: mcData.itemsByName.ender_pearl.id, cooldownTicks: 20 });
  assert.ok(driver.itemCooldownRemainingMs('ender_pearl') >= 700);

  // Respawn atomically clears bot.currentWindow, marks activeWindowClick closed/blocked, and emits windowClose
  const openWin = { id: 3, type: 'minecraft:chest', slots: Array(63).fill(null), inventoryStart: 27, inventoryEnd: 63 };
  bot.currentWindow = openWin;
  driver.ledger.open(3);
  driver.ledger.bindWindow(openWin);
  const inFlightPin = { window: openWin, closed: false, blocked: false };
  driver.session.activeWindowClick = inFlightPin;
  let closedWin = null;
  bot.once('windowClose', (w) => { closedWin = w; });

  bot.emit('respawn');
  assert.equal(bot.currentWindow, null);
  assert.equal(closedWin, openWin);
  assert.equal(inFlightPin.closed, true);
  assert.equal(inFlightPin.blocked, true);
  assert.equal(driver.session.activeWindowClick, null);
  assert.equal(driver.ledger.current, null);

  // inspectWindow always provides stackSize
  driver.ledger.apply(bot, { windowId: 0, slot: 36, item: { present: true, itemId: mcData.itemsByName.ender_pearl.id, itemCount: 8 } }, false);
  const winView = inspectWindow(driver);
  const pearl = winView.playerSlots.find((s) => s.slot === 36);
  assert.equal(pearl?.stackSize, 16);

  await driver.disconnect();
});

test('dig-763 scales dig wait time under low server TPS and cleanly cancels on forcedMove out of reach (#104)', async () => {
  const bot = makeMockBot();
  const body = new EventEmitter();
  body.telemetryData = { serverTpsSamples: [10, 10, 10, 10, 10] }; // 10 TPS -> 2x wall-clock time
  installDig763(bot, { body, getEpoch: () => 1, getDimension: () => 'overworld', confirmTimeoutMs: 200 });

  const block = {
    name: 'stone',
    diggable: true,
    position: { x: 2, y: 64, z: 0 },
    digTime: () => 60, // 60ms at 20 TPS -> 120ms at 10 TPS
  };
  const session = bot.dig763.startDig(block, { face: 1, epoch: 1 });
  // Trigger forcedMove pulling bot 12 blocks away while digging (after status: 0 sent, before status: 2)
  await new Promise((r) => setTimeout(r, 20));
  bot.entity.position = { x: 15, y: 64, z: 0 };
  bot.emit('forcedMove');

  const receipt = await session.promise;
  assert.equal(receipt.reason, 'aborted_clean');
  assert.equal(receipt.effects, FX.CONFIRMED);
  assert.equal(bot._client.writes.some((w) => w.name === 'block_dig' && w.data.status === 1), true);
  assert.equal(bot._client.writes.some((w) => w.name === 'block_dig' && w.data.status === 2), false);
  bot.dig763.destroy();
});
