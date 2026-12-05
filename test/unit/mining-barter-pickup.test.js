import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import minecraftData from 'minecraft-data';

import {
  validateCapabilityArgs,
  validatePlaybookParams,
  isWildTreeLogName,
} from '../../dist/contracts/index.js';
import { chooseMiningTool } from '../../dist/body/policies.js';
import { quoteDig } from '../../dist/body/world/work-quote.js';
import { expandBlockPatterns } from '../../dist/body/world-query/index.js';
import { TerrainView } from '../../dist/body/navigation/index.js';
import { executeDrop } from '../../dist/body/v5/control-executor.js';
import { createPickupController } from '../../dist/body/inventory/pickup.js';
import { PLAYBOOK_MODULES, createHelpers } from '../../dist/runner/playbooks/index.js';

const mcData = minecraftData('1.20.1');
const v3 = (x, y, z) => new Vec3(x, y, z);

test('B-2: tend(barter) validates contract, filters busy/baby/hostile piglins, and executes 3-band hybrid strategy', async () => {
  const validParams = validatePlaybookParams('tend', { action: 'barter', limit: 1, radius: 16, silent: true });
  assert.equal(validParams.action, 'barter');

  // Contract validates mc.drop({ toEntityId }) and rejects combining with stepAway/toPlayer
  const dropArgs = validateCapabilityArgs('mc.drop', { item: 'gold_ingot', count: 1, toEntityId: 42 });
  assert.equal(dropArgs.toEntityId, 42);
  assert.throws(() => validateCapabilityArgs('mc.drop', { item: 'gold_ingot', toEntityId: 42, stepAway: true }));
  assert.throws(() => validateCapabilityArgs('mc.drop', { item: 'gold_ingot', toEntityId: 42, toPlayer: 'Steve' }));

  // Band 1 (<= 2.6m): skips baby, aggressive, and gold-holding piglins -> right-clicks idle adult #4
  let gold = 4;
  const calls = [];
  const mcBand1 = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 }, inventory: { gold_ingot: gold } }),
    find: async ({ kind }) => kind === 'entities'
      ? [
          { id: 1, name: 'piglin', distance: 1.5, isBaby: true, pos: { x: 1.5, y: 64, z: 0 } },
          { id: 2, name: 'piglin', distance: 1.8, aggressive: true, pos: { x: 1.8, y: 64, z: 0 } },
          { id: 3, name: 'piglin', distance: 2.0, offhand: 'gold_ingot', pos: { x: 2.0, y: 64, z: 0 } },
          { id: 4, name: 'piglin', distance: 2.2, pos: { x: 2.2, y: 64, z: 0 } },
        ]
      : [],
    equip: async (args) => { calls.push(['equip', args.item]); return { status: 'ok', effects: 'confirmed', equipped: true }; },
    use: async (args) => { calls.push(['use', args.aim.entityId]); gold--; return { status: 'ok', effects: 'confirmed' }; },
    drop: async () => { throw new Error('Band 1 should use direct right-click, not drop'); },
    wait: async () => {},
  };
  const r1 = await PLAYBOOK_MODULES.tend.run(validParams, { mc: mcBand1, helpers: createHelpers(mcBand1, {}) });
  assert.equal(r1.status, 'ok');
  assert.equal(r1.confirmed, 1);
  assert.deepEqual(calls, [['equip', 'gold_ingot'], ['use', 4]]);

  // Band 2 (2.6..5.5m): uses stationary aimed mc.drop({ toEntityId }) directly without walking
  gold = 3;
  const calls2 = [];
  const mcBand2 = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 }, inventory: { gold_ingot: gold } }),
    find: async ({ kind }) => kind === 'entities'
      ? [{ id: 7, name: 'piglin', distance: 4.0, pos: { x: 4, y: 64, z: 0 } }]
      : [],
    move: async () => { throw new Error('Band 2 (4.0m) should not wander/move'); },
    drop: async (args) => { calls2.push(['drop', args.toEntityId, args.item]); gold--; return { status: 'ok', effects: 'confirmed', count: 1 }; },
    wait: async () => {},
  };
  const r2 = await PLAYBOOK_MODULES.tend.run(validParams, { mc: mcBand2, helpers: createHelpers(mcBand2, {}) });
  assert.equal(r2.status, 'ok');
  assert.deepEqual(calls2, [['drop', 7, 'gold_ingot']]);

  // Band 3 (> 5.5m): dynamic mc.move({ entityId, range: 4.5 }) then aimed drop
  gold = 2;
  let piglinDist = 9.0;
  const calls3 = [];
  const mcBand3 = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 }, inventory: { gold_ingot: gold } }),
    find: async ({ kind }) => kind === 'entities'
      ? [{ id: 9, name: 'piglin', distance: piglinDist, pos: { x: piglinDist, y: 64, z: 0 } }]
      : [],
    move: async (args) => { calls3.push(['move', args.entityId, args.range]); piglinDist = 4.2; return { status: 'ok', reached: true, effects: 'confirmed' }; },
    drop: async (args) => { calls3.push(['drop', args.toEntityId]); gold--; return { status: 'ok', effects: 'confirmed', count: 1 }; },
    wait: async () => {},
  };
  const r3 = await PLAYBOOK_MODULES.tend.run(validParams, { mc: mcBand3, helpers: createHelpers(mcBand3, {}) });
  assert.equal(r3.status, 'ok');
  assert.deepEqual(calls3, [['move', 9, 4.5], ['drop', 9]]);

  // executeDrop({ toEntityId }) blocks if entity is >6m or standing in lava
  const lavaTerrain = new TerrainView({
    registry: mcData,
    blockAt: (p) => Math.floor(p.x) === 3 && Math.floor(p.y) === 64 && Math.floor(p.z) === 0
      ? { name: 'lava', boundingBox: 'empty' }
      : { name: Math.floor(p.y) <= 63 ? 'stone' : 'air', boundingBox: Math.floor(p.y) <= 63 ? 'block' : 'empty' },
  });
  const makeDropDriver = (entityPos) => {
    const bot = {
      entity: { position: v3(0.5, 64, 0.5), eyeHeight: 1.62 },
      game: { dimension: 'the_nether' },
      currentWindow: null,
      inventory: { id: 0, slots: new Array(46).fill(null) },
      entities: { 99: { id: 99, name: 'piglin', isValid: true, position: v3(entityPos.x, entityPos.y, entityPos.z), height: 1.95 } },
      clickWindow: () => { throw new Error('must not dispatch on blocked drop'); },
    };
    return {
      epoch: 1,
      session: { bot, ended: false, slotReceipt: 1, excludedDropIds: new Set() },
      ledger: { seq: 1, windowGeneration: 1, item: (i) => i === 9 ? { name: 'gold_ingot', count: 4 } : null },
      terrain: () => lavaTerrain,
      data: mcData,
      operation: (_ctx, fn) => fn({ bot, epoch: 1, guard() {}, signal: new AbortController().signal, wait: (p) => p }),
      inventoryWindow: () => ({ valid: () => true, initialized: () => true, slot: (i) => i === 9 ? { name: 'gold_ingot', count: 4 } : null, cursor: () => null }),
      inventoryReady: async () => true,
      aimOnWire: async () => { throw new Error('must not aim on blocked drop'); },
    };
  };
  const tooFar = await executeDrop(makeDropDriver({ x: 8, y: 64, z: 0 }), { item: 'gold_ingot', count: 1, toEntityId: 99 });
  assert.equal(tooFar.status, 'blocked');
  assert.equal(tooFar.reason, 'target_too_far');
  const inLava = await executeDrop(makeDropDriver({ x: 3.5, y: 64, z: 0.5 }), { item: 'gold_ingot', count: 1, toEntityId: 99 });
  assert.equal(inLava.status, 'blocked');
  assert.equal(inLava.reason, 'unsafe_drop_target');
});

test('#27/#28/#33: withReflexSafeHand recovers from reflex pause on equip and held_item_mismatch', async () => {
  let equipAttempts = 0;
  let useAttempts = 0;
  const mc = {
    equip: async () => {
      equipAttempts++;
      if (equipAttempts === 1) return { status: 'checkpoint', reason: 'paused_by_reflex', dispatch: 'notSent', effects: 'confirmed' };
      return { status: 'ok', effects: 'confirmed', equipped: true };
    },
    use: async () => {
      useAttempts++;
      if (useAttempts === 1) return { status: 'blocked', reason: 'held_item_mismatch', dispatch: 'notSent', effects: 'confirmed' };
      return { status: 'ok', effects: 'confirmed' };
    },
  };
  const helpers = createHelpers(mc, {});
  const res = await helpers.withReflexSafeHand('torch', () => mc.use({ via: 'block', held: 'torch' }));
  assert.equal(res.status, 'ok');
  assert.equal(equipAttempts, 3); // 1 paused -> retry 2 ok -> mismatch -> re-equip 3 ok
  assert.equal(useAttempts, 2);
});

test('#17/#38/#39/#77/#82/#85/#86/#87: Tool durability/enchantment protection, dig hazards, and wild-log filter', () => {
  const diaPickId = mcData.itemsByName.diamond_pickaxe.id;
  const ironPickId = mcData.itemsByName.iron_pickaxe.id;

  // Enchanted pickaxe at remaining durability <= 2 is protected from shattering
  const lowEnchPick = { name: 'diamond_pickaxe', itemId: diaPickId, slot: 36, maxDurability: 1561, damage: 1559, enchants: [{ name: 'efficiency', lvl: 5 }] };
  const healthyIron = { name: 'iron_pickaxe', itemId: ironPickId, slot: 37, maxDurability: 250, damage: 10, enchants: [] };
  const picked = chooseMiningTool({
    block: { name: 'stone', hardness: 1.5, harvestTools: { [diaPickId]: true, [ironPickId]: true } },
    items: [lowEnchPick, healthyIron],
    itemsByName: mcData.itemsByName,
  });
  assert.equal(picked.item.name, 'iron_pickaxe');

  // Fortune III beats faster Efficiency V plain pickaxe on diamond_ore
  const eff5 = { name: 'diamond_pickaxe', itemId: diaPickId, slot: 36, maxDurability: 1561, damage: 0, enchants: [{ name: 'efficiency', lvl: 5 }] };
  const fort3 = { name: 'iron_pickaxe', itemId: ironPickId, slot: 37, maxDurability: 250, damage: 0, enchants: [{ name: 'fortune', lvl: 3 }] };
  const oreChoice = chooseMiningTool({
    block: { name: 'diamond_ore', hardness: 3, harvestTools: { [diaPickId]: true, [ironPickId]: true } },
    items: [eff5, fort3],
    itemsByName: mcData.itemsByName,
  });
  assert.equal(oreChoice.item.slot, 37);

  // Ender chest requires Silk Touch by default
  const noSilk = chooseMiningTool({
    block: { name: 'ender_chest', hardness: 22.5, harvestTools: { [diaPickId]: true } },
    items: [eff5],
    itemsByName: mcData.itemsByName,
  });
  assert.equal(noSilk.item, null);
  assert.equal(noSilk.reason, 'needs_silk_touch');

  const silkPick = { name: 'diamond_pickaxe', itemId: diaPickId, slot: 38, maxDurability: 1561, damage: 0, enchants: [{ name: 'silk_touch', lvl: 1 }] };
  const withSilk = chooseMiningTool({
    block: { name: 'ender_chest', hardness: 22.5, harvestTools: { [diaPickId]: true } },
    items: [eff5, silkPick],
    itemsByName: mcData.itemsByName,
  });
  assert.equal(withSilk.item.slot, 38);

  // quoteDig blocks spawner, budding_amethyst, infested_stone, 16m piglin gold ore, and waterlogged wall
  const makeQuoteWorld = (overrideMap) => {
    const bot = {
      registry: mcData,
      blockAt: (p) => {
        const k = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
        if (overrideMap[k]) return overrideMap[k];
        if (Math.floor(p.y) <= 63) return { name: 'stone', boundingBox: 'block', diggable: true, hardness: 1.5 };
        return { name: 'air', boundingBox: 'empty', diggable: false, hardness: 0 };
      },
    };
    return new TerrainView(bot);
  };
  const pose = { feet: { x: 0.5, y: 64, z: 0.5 }, onGround: true, eyeHeight: 1.62 };
  const toolCtx = { items: [healthyIron], held: healthyIron };

  const qSpawner = quoteDig(makeQuoteWorld({ '2,64,0': { name: 'spawner', boundingBox: 'block', diggable: true, hardness: 5 } }), pose, { x: 2, y: 64, z: 0 }, toolCtx);
  assert.equal(qSpawner.ok, false);
  assert.equal(qSpawner.reason, 'protected_special_block');

  const qInfested = quoteDig(makeQuoteWorld({ '2,64,0': { name: 'infested_stone', boundingBox: 'block', diggable: true, hardness: 0.75 } }), pose, { x: 2, y: 64, z: 0 }, toolCtx);
  assert.equal(qInfested.ok, false);
  assert.equal(qInfested.reason, 'infested_block_hazard');

  const qGoldPiglin = quoteDig(
    makeQuoteWorld({ '2,64,0': { name: 'nether_gold_ore', boundingBox: 'block', diggable: true, hardness: 3 } }),
    pose,
    { x: 2, y: 64, z: 0 },
    toolCtx,
    { dimension: 'the_nether', nearbyEntities: [{ id: 5, name: 'piglin', position: v3(6, 64, 0), isValid: true }] }
  );
  assert.equal(qGoldPiglin.ok, false);
  assert.equal(qGoldPiglin.reason, 'piglin_guarded_gold_block');

  const qWaterlogged = quoteDig(
    makeQuoteWorld({
      '2,64,0': { name: 'stone', boundingBox: 'block', diggable: true, hardness: 1.5 },
      '2,65,0': { name: 'oak_stairs', boundingBox: 'block', getProperties: () => ({ waterlogged: true }), properties: { waterlogged: true } },
    }),
    pose,
    { x: 2, y: 64, z: 0 },
    toolCtx,
    { allowWater: false, corridorCells: [{ x: 2, y: 64, z: 0 }] }
  );
  assert.equal(qWaterlogged.ok, false);
  assert.equal(qWaterlogged.reason, 'water_hazard');

  // #85: isWildTreeLogName excludes stripped logs and 6-sided processed wood while keeping wild tree logs/stems
  const logs = expandBlockPatterns(['#logs'], mcData.blocksByName);
  assert.ok(logs.includes('oak_log') && logs.includes('crimson_stem'));
  assert.equal(isWildTreeLogName('oak_log'), true);
  assert.equal(isWildTreeLogName('crimson_stem'), true);
  assert.equal(isWildTreeLogName('stripped_oak_log'), false);
  assert.equal(isWildTreeLogName('oak_wood'), false);
});

test('#99: PickupController follows merged same-item drop within 2m instead of failing drop_vanished', async () => {
  const listeners = new Map();
  const client = {
    on: (ev, fn) => { (listeners.get(ev) ?? listeners.set(ev, new Set()).get(ev)).add(fn); },
    off: (ev, fn) => { listeners.get(ev)?.delete(fn); },
    emit: (ev, payload) => { for (const fn of listeners.get(ev) ?? []) fn(payload); },
  };
  let diamondCount = 0;
  const itemIx = mcData.supportFeature('metadataIxOfItem');
  const drop1 = { id: 101, name: 'item', isValid: true, position: v3(2.0, 64, 0.5), metadata: { [itemIx]: { present: true } }, getDroppedItem: () => ({ name: 'diamond', count: 1 }) };
  const drop2 = { id: 102, name: 'item', isValid: true, position: v3(2.4, 64, 0.5), metadata: { [itemIx]: { present: true } }, getDroppedItem: () => ({ name: 'diamond', count: 2 }) };
  const bot = {
    entity: { id: 1, position: v3(0.5, 64, 0.5), width: 0.6, height: 1.8 },
    game: { dimension: 'overworld' },
    registry: mcData,
    entities: { 101: drop1, 102: drop2 },
    _client: client,
    on: () => {},
    off: () => {},
  };
  let navStep = 0;
  const ctrl = createPickupController({
    bot,
    session: { excludedDropIds: new Set(), trackedDrops: new Map(), entitySpawnKeys: new Map(), collectedBySelf: new Map(), collectedByOther: new Map() },
    data: mcData,
    getAuthoritativeCount: (n) => n === 'diamond' ? diamondCount : 0,
    runNavigation: async () => {
      navStep++;
      if (navStep === 1) {
        // Original drop 101 merges into drop 102 mid-walk!
        delete bot.entities[101];
        drop1.isValid = false;
        client.emit('entity_destroy', { entityIds: [101] });
        return { reached: false, reason: 'target_gone', effects: 'confirmed' };
      }
      // Second step reaches merged drop 102 and collects it
      bot.entity.position = v3(2.3, 64, 0.5);
      delete bot.entities[102];
      drop2.isValid = false;
      diamondCount = 2;
      client.emit('collect', { collectorEntityId: 1, collectedEntityId: 102, pickupItemCount: 2 });
      return { reached: true, effects: 'confirmed' };
    },
  });
  const res = await ctrl.pickup({ entityId: 101, timeoutMs: 2000 }, { signal: new AbortController().signal, guard() {} });
  assert.equal(res.status, 'ok');
  assert.equal(res.collected, true);
  assert.equal(res.obtained, 2);
});
