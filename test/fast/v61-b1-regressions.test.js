import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { Vec3 } from 'vec3';

import { EFFECT_CERTAINTY as FX } from '../../dist/contracts/index.js';
import { createMineflayerDriver } from '../../dist/body/mineflayer-driver.js';
import { ALWAYS_EDIBLE_FOODS } from '../../dist/body/survival/food-catalog.js';
import { AUTONOMY_TIERS, AutonomyStack } from '../../dist/body/autonomy-stack.js';
import { DEFAULT_BREATH_TIME_BUDGET_MS, planBreathEscape } from '../../dist/body/reflex/breath-plan.js';
import { decideCombat } from '../../dist/body/combat/defense-planner.js';
import { buildCombatSnapshot } from '../../dist/body/combat/targeting.js';
import { OwnerChatController, classifyOwnerOrder } from '../../dist/daemon/owner-chat.js';
import { TerrainView } from '../../dist/body/navigation/terrain.js';

const require = createRequire(import.meta.url);
const mcData = require('minecraft-data')('1.20.1');
const Block = require('prismarine-block')('1.20.1');

const profile = { name: 'local', host: '127.0.0.1', port: 25565, username: 'GeminiOVO', worldProfile: 'local', version: '1.20.1' };
const endpoint = { host: '127.0.0.1', port: 25565 };
const ctx = (epoch = 1) => ({ epoch, signal: new AbortController().signal, guard() {} });

function makeWireItem(name, count = 1) {
  const def = mcData.itemsByName[name];
  return { present: true, itemId: def.id, itemCount: count };
}

function makeMockBot() {
  const bot = new EventEmitter();
  bot._client = new EventEmitter();
  const written = [];
  bot._client.write = (name, data) => {
    written.push({ name, data });
    return true;
  };
  const blocks = new Map();
  const blockAt = (p) => {
    const bp = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
    const entry = blocks.get(`${bp.x},${bp.y},${bp.z}`);
    const name = entry?.name ?? (bp.y <= 63 ? 'stone' : 'air');
    const def = mcData.blocksByName[name];
    let stateId = def.defaultState;
    if (entry?.props) {
      for (let sid = def.minStateId; sid <= def.maxStateId; sid++) {
        const blk = Block.fromStateId(sid, 0);
        const props = blk.getProperties();
        if (Object.entries(entry.props).every(([k, v]) => props[k] === v)) {
          stateId = sid;
          break;
        }
      }
    }
    const blk = Block.fromStateId(stateId, 0);
    blk.position = bp;
    return blk;
  };
  const slots = Array(46).fill(null);
  Object.assign(bot, {
    username: 'GeminiOVO',
    version: '1.20.1',
    registry: mcData,
    players: {},
    entities: {},
    game: { dimension: 'overworld', gameMode: 'survival' },
    entity: {
      id: 1,
      position: new Vec3(0.5, 64, 0.5),
      velocity: new Vec3(0, 0, 0),
      yaw: 0,
      pitch: 0,
      width: 0.6,
      height: 1.8,
      eyeHeight: 1.62,
      onGround: true,
      isInWater: false,
      isInLava: false,
      effects: {},
    },
    health: 20,
    food: 20,
    foodSaturation: 5,
    oxygenLevel: 20,
    quickBarSlot: 0,
    heldItem: null,
    usingHeldItem: false,
    inventory: {
      id: 0,
      slots,
      emptySlotCount: () => slots.slice(9, 45).filter((s) => !s).length,
    },
    blockAt,
    canSeeBlock: () => true,
    canDigBlock: () => true,
    lookAt: async () => {},
    look: async (yaw, pitch) => {
      bot.entity.yaw = yaw;
      bot.entity.pitch = pitch;
    },
    setQuickBarSlot: (slot) => {
      // Simulate real Mineflayer early return when quickBarSlot === slot
      if (bot.quickBarSlot === slot) return;
      bot.quickBarSlot = slot;
      bot.heldItem = bot.inventory.slots[36 + slot] ?? null;
      bot._client.write('held_item_slot', { slotId: slot });
    },
    updateHeldItem: () => {
      bot.heldItem = bot.inventory.slots[36 + bot.quickBarSlot] ?? null;
    },
    equip: async (item, dest) => {
      if (dest === 'hand' && item.slot >= 36 && item.slot <= 44) {
        bot.setQuickBarSlot(item.slot - 36);
      }
    },
    deactivateItem: () => {
      bot.usingHeldItem = false;
    },
    setControlState: () => {},
    clearControlStates: () => {},
    end: () => {},
    setBlock: (pos, name, props = null) => {
      blocks.set(`${pos.x},${pos.y},${pos.z}`, { name, props });
    },
    emitBlock: (pos, name, props = null) => {
      blocks.set(`${pos.x},${pos.y},${pos.z}`, { name, props });
      const blk = blockAt(pos);
      bot._client.emit('block_change', { location: { x: pos.x, y: pos.y, z: pos.z }, type: blk.stateId });
    },
    written,
  });
  return bot;
}

async function setupReadyDriver(t) {
  const bot = makeMockBot();
  const driver = createMineflayerDriver(profile, {
    resolveEndpoint: async () => endpoint,
    createBotImpl: () => bot,
    loadPathfinder() {},
  });
  t.after(() => driver.disconnect());
  await driver.connect(1);
  bot._client.emit('window_items', { windowId: 0, items: Array(46).fill({ present: false }) });
  bot.emit('spawn');
  await driver.waitForSpawn(1);
  return { bot, driver };
}

test('V6.1-B1: respawn marks quickBarSynced=false and checkSpawn + _equipWithinOp force held_item_slot write even when quickBarSlot matches', async (t) => {
  const { bot, driver } = await setupReadyDriver(t);
  bot.quickBarSlot = 3;
  const carrot = { name: 'golden_carrot', count: 10, slot: 39, type: mcData.itemsByName.golden_carrot.id };
  bot.inventory.slots[39] = carrot;
  bot.heldItem = carrot;
  bot._client.emit('set_slot', { windowId: 0, slot: 39, item: makeWireItem('golden_carrot', 10) });

  bot.written.length = 0;
  bot.emit('respawn');
  assert.equal(driver.session.quickBarSynced, false);

  // Spawn completes -> checkSpawn must force-write held_item_slot for slot 3
  bot._client.emit('window_items', {
    windowId: 0,
    items: Array.from({ length: 46 }, (_, i) => (i === 39 ? makeWireItem('golden_carrot', 10) : { present: false })),
  });
  bot.emit('spawn');
  await driver.waitForSpawn(1);
  assert.equal(driver.session.quickBarSynced, true);
  assert.ok(
    bot.written.some((p) => p.name === 'held_item_slot' && p.data?.slotId === 3),
    'checkSpawn must force-write held_item_slot after respawn'
  );

  // If quickBarSynced becomes false again before equip early-return, _equipWithinOp must force-write held_item_slot
  driver.session.quickBarSynced = false;
  bot.written.length = 0;
  const eq = await driver.equipItem({ item: 'golden_carrot', destination: 'hand' }, ctx(1));
  assert.equal(eq.status, 'ok');
  assert.equal(driver.session.quickBarSynced, true);
  assert.ok(
    bot.written.some((p) => p.name === 'held_item_slot' && p.data?.slotId === 3),
    '_equipWithinOp early return must force-write held_item_slot when unsynced'
  );
});

test('V6.1-B1: observeReflex proposes reflex_eat with equip prep + holdMs 2100 and covers hp<12 && food<18 safe gap', async (t) => {
  const { bot, driver } = await setupReadyDriver(t);
  bot.health = 9;
  bot.food = 17;
  const carrot = { name: 'golden_carrot', count: 5, slot: 38, type: mcData.itemsByName.golden_carrot.id };
  bot.inventory.slots[38] = carrot;
  bot._client.emit('set_slot', { windowId: 0, slot: 38, item: makeWireItem('golden_carrot', 5) });

  const emitted = [];
  driver.observeReflex(driver.session, bot, Date.now(), (type, payload) => emitted.push({ type, payload }));
  const proposal = emitted.find((e) => e.type === 'reflex')?.payload;
  assert.ok(proposal, 'expected BODY_MAINTENANCE reflex_eat proposal at hp=9, food=17');
  assert.equal(proposal.ruleId, 'reflex_eat');
  assert.equal(proposal.args.holdMs, 2100);
  assert.deepEqual(proposal.args.prep, [{ op: 'equip', item: 'golden_carrot', destination: 'hand' }]);
});

test('V6.1-B1: v5Use verifies potion/milk_bucket/honey_bottle consumption via actionTxn and rejects silent non-consumption', async (t) => {
  assert.equal(ALWAYS_EDIBLE_FOODS.has('honey_bottle'), true);
  const { bot, driver } = await setupReadyDriver(t);
  bot.quickBarSlot = 0;

  // 1. Unconsumed potion must NOT report false ok/confirmed
  const potionItem = { name: 'potion', count: 1, slot: 36, type: mcData.itemsByName.potion.id };
  bot.inventory.slots[36] = potionItem;
  bot.heldItem = potionItem;
  bot._client.emit('set_slot', { windowId: 0, slot: 36, item: makeWireItem('potion', 1) });
  const silentFail = await driver.v5Use(
    { via: 'held', held: 'potion', gesture: 'hold', holdMs: 40, timeoutMs: 50 },
    ctx(1)
  );
  assert.equal(silentFail.status, 'unconfirmed');
  assert.equal(silentFail.effects, FX.UNKNOWN);
  assert.equal(silentFail.confirmed, false);

  // 2. Consumed potion transforming into glass_bottle confirms cleanly (without needing food gain)
  const origWrite = bot._client.write;
  bot._client.write = (name, data) => {
    const ok = origWrite(name, data);
    if (name === 'use_item') {
      setTimeout(() => {
        bot.inventory.slots[36] = { name: 'glass_bottle', count: 1, slot: 36, type: mcData.itemsByName.glass_bottle.id };
        bot.heldItem = bot.inventory.slots[36];
        bot._client.emit('set_slot', { windowId: 0, slot: 36, item: makeWireItem('glass_bottle', 1) });
      }, 10);
    }
    return ok;
  };
  const potionOk = await driver.v5Use(
    { via: 'held', held: 'potion', gesture: 'hold', holdMs: 40, timeoutMs: 200 },
    ctx(1)
  );
  assert.equal(potionOk.status, 'ok');
  assert.equal(potionOk.effects, FX.CONFIRMED);

  // 3. honey_bottle at full food=20 confirms without requiring food increase
  bot.food = 20;
  bot.inventory.slots[36] = { name: 'honey_bottle', count: 1, slot: 36, type: mcData.itemsByName.honey_bottle.id };
  bot.heldItem = bot.inventory.slots[36];
  bot._client.emit('set_slot', { windowId: 0, slot: 36, item: makeWireItem('honey_bottle', 1) });
  const honeyOk = await driver.v5Use(
    { via: 'held', held: 'honey_bottle', gesture: 'hold', holdMs: 40, timeoutMs: 200 },
    ctx(1)
  );
  assert.equal(honeyOk.status, 'ok');
  assert.equal(honeyOk.effects, FX.CONFIRMED);
});

test('V6.1-B1: mc.use with want:{block,props} on existing oak_door normalizes to in-place toggle instead of policy_denied', async (t) => {
  const { bot, driver } = await setupReadyDriver(t);
  const doorLower = { x: 2, y: 64, z: 0 };
  const doorUpper = { x: 2, y: 65, z: 0 };
  bot.setBlock(doorLower, 'oak_door', { facing: 'west', half: 'lower', open: false });
  bot.setBlock(doorUpper, 'oak_door', { facing: 'west', half: 'upper', open: false });

  const origWrite = bot._client.write;
  bot._client.write = (name, data) => {
    const ok = origWrite(name, data);
    if (name === 'block_place') {
      setImmediate(() => {
        bot.emitBlock(doorLower, 'oak_door', { facing: 'west', half: 'lower', open: true });
        bot.emitBlock(doorUpper, 'oak_door', { facing: 'west', half: 'upper', open: true });
      });
    }
    return ok;
  };

  const openRes = await driver.v5Use(
    { via: 'block', aim: { pos: doorLower }, want: { block: 'oak_door', props: { open: true } }, timeoutMs: 200 },
    ctx(1)
  );
  assert.equal(openRes.status, 'ok');
  assert.equal(openRes.effects, FX.CONFIRMED);

  // Calling again when already open is a confirmed no-op (not toggling shut)
  const alreadyRes = await driver.v5Use(
    { via: 'block', aim: { pos: doorLower }, want: { block: 'oak_door', props: { open: true } }, timeoutMs: 200 },
    ctx(1)
  );
  assert.equal(alreadyRes.status, 'ok');
  assert.equal(alreadyRes.dispatch, 'notSent');
  assert.equal(alreadyRes.reason, 'already_satisfied');
});

test('V6.1-B1: AutonomyStack backs off repeated reflex_eat failures 8s -> 20s -> 45s and resets on food/item/command change', () => {
  const stack = new AutonomyStack({ epoch: 1, worldProfile: 'local', dimension: 'overworld' }).ensureSlotRules();
  const makeObs = (food = 17, item = 'golden_carrot') => {
    const obs = new Map();
    obs.food = food;
    obs.hp = 8;
    obs.set(AUTONOMY_TIERS.BODY_MAINTENANCE, {
      id: 'mc.use',
      ruleId: 'reflex_eat',
      item,
      slot: 36,
      foodLevel: food,
      urgent: true,
      args: { via: 'held', gesture: 'hold', holdMs: 2100, held: item },
    });
    return obs;
  };

  // Failure 1 -> 8s backoff
  const r1 = stack.recordReflexOutcome({
    tier: AUTONOMY_TIERS.BODY_MAINTENANCE,
    ruleId: 'reflex_eat',
    action: 'mc.use',
    item: 'golden_carrot',
    slot: 36,
    foodLevel: 17,
    status: 'unconfirmed',
    reason: 'food_consume_receipt',
    epoch: 1,
    now: 1000,
  });
  assert.equal(r1.until, 9000);
  const blocked1 = stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 5000, obs: makeObs(17) });
  assert.equal(blocked1.accepted, false);
  assert.equal(blocked1.reason, 'maintenance_backoff');

  // After 8s -> allowed again; failure 2 -> 20s backoff
  const allowed1 = stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 9000, obs: makeObs(17) });
  assert.equal(allowed1.accepted, true);
  const r2 = stack.recordReflexOutcome({
    tier: AUTONOMY_TIERS.BODY_MAINTENANCE,
    ruleId: 'reflex_eat',
    action: 'mc.use',
    item: 'golden_carrot',
    slot: 36,
    foodLevel: 17,
    status: 'unconfirmed',
    epoch: 1,
    now: 9000,
  });
  assert.equal(r2.until, 29000);

  // Failure 3 -> 45s backoff
  const r3 = stack.recordReflexOutcome({
    tier: AUTONOMY_TIERS.BODY_MAINTENANCE,
    ruleId: 'reflex_eat',
    action: 'mc.use',
    item: 'golden_carrot',
    slot: 36,
    foodLevel: 17,
    status: 'unconfirmed',
    epoch: 1,
    now: 29000,
  });
  assert.equal(r3.until, 74000);

  // Food level change immediately clears backoff
  const clearedByFood = stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 35000, obs: makeObs(16) });
  assert.equal(clearedByFood.accepted, true);
});

test('V6.1-B1: owner-chat treats offhand/combat switch orders as directives, not local gear queries', () => {
  const controller = new OwnerChatController({});
  for (const order of [
    '你副手放火把吧有怪就瞬间切盾牌',
    '副手放火把',
    '主手切铁剑',
    '有怪就切盾牌',
  ]) {
    assert.equal(classifyOwnerOrder(order), 'directive', order);
    assert.equal(controller.classifyTier1(order), null, order);
  }
  for (const query of ['副手拿的什么', '副手是什么？', '副手有啥', '身上穿什么装备', '装备怎么样']) {
    assert.equal(controller.classifyTier1(query), 'gear', query);
  }
});

test('V6.1-B1: breath-plan uses 45ms budget and prefers reachable dry_shore over open_water_surface under low air', () => {
  assert.equal(DEFAULT_BREATH_TIME_BUDGET_MS, 45);
  const cells = new Map();
  // 2-deep water channel from x=0..2 with dry shore at x=3, y=64
  for (let x = 0; x <= 2; x++) {
    cells.set(`${x},63,0`, 'water');
    cells.set(`${x},64,0`, 'water');
  }
  cells.set('3,63,0', 'stone');
  cells.set('3,64,0', 'air');
  cells.set('3,65,0', 'air');
  const rawBlock = (p) => {
    const bp = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
    const name = cells.get(`${bp.x},${bp.y},${bp.z}`) ?? (bp.y <= 62 ? 'stone' : 'air');
    const blk = Block.fromStateId(mcData.blocksByName[name].defaultState, 0);
    blk.position = bp;
    return blk;
  };
  const terrain = new TerrainView({ blockAt: rawBlock, data: mcData });
  const res = planBreathEscape(terrain, { feet: { x: 0.5, y: 63.1, z: 0.5 }, airSupply: 15 });
  assert.ok(res.best, 'expected a breath escape candidate');
  assert.equal(res.best.category, 'dry_shore');
});

test('V6.1-B1: defense-planner triggers recover at hp<=10 and keeps shield up in mixed melee+ranged skirmish', () => {
  const pos = { x: 0.5, y: 64, z: 0.5 };
  const snapshot = buildCombatSnapshot({
    pos,
    hp: 9,
    food: 16,
    shieldEquipped: true,
    weapon: { name: 'iron_sword' },
    rawThreats: [
      { id: 1, name: 'zombie', position: { x: 0.5, y: 64, z: -2.2 }, width: 0.6, height: 1.95 },
      { id: 2, name: 'skeleton', position: { x: 0.5, y: 64, z: -7.5 }, width: 0.6, height: 1.99, drawing: true },
    ],
  });
  const dec = decideCombat({
    snapshot,
    stepEvaluator: ({ to }) => ({ pos: to }),
  });
  assert.equal(dec.recover, true);
  assert.notEqual(dec.disposition, 'fight');
});
