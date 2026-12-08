import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const mcData = require('minecraft-data')('1.20.1');

import { WindowTransport } from '#dist/body/inventory/window-transport.js';
import { preScreenWorkStances } from '#dist/body/navigation/goals.js';
import { TerrainView } from '#dist/body/navigation/terrain.js';
import { quoteDig } from '#dist/body/world/work-quote.js';

test('Wave 1 #1: preScreenWorkStances accepts standable stairs, bottom slabs, and farmland', () => {
  const surfaces = new Map([
    ['1,64,0', 64.5],     // oak_stairs / bottom slab
    ['-1,64,0', 63.9375], // farmland / dirt_path
    ['0,64,1', 64.0],     // normal solid block
  ]);
  const terrain = {
    at: () => ({ isWater: false, isHazard: false, isClimbable: false }),
    surfaceAt: (p) => surfaces.get(`${p.x},${p.y},${p.z}`) ?? null,
    hasBodyClearance: (_p, y) => Number.isFinite(y),
  };

  const stances = preScreenWorkStances([{ x: 0, y: 65, z: 0 }], 'dig', terrain, { reach: 3 });
  assert.equal(stances.has('0,64,1'), true, 'normal full block stance must be accepted');
  assert.equal(stances.has('1,64,0'), true, 'stairs / slab stance (surf = sy + 0.5) must be accepted');
  assert.equal(stances.has('-1,64,0'), true, 'farmland stance (surf = sy - 0.0625) must be accepted');
});

test('Wave 1 #2: quoteDig blocks grounded underwater 5x slow-dig without Aqua Affinity', () => {
  const view = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (y <= 63) return 'stone';
      if (x === 1 && y === 64 && z === 0) return 'iron_block';
      if (x === 1 && y >= 65 && z === 0) return 'stone';
      return 'water';
    },
  });

  const res = quoteDig(
    view,
    { feet: { x: 0.5, y: 64, z: 0.5 }, eyeHeight: 1.62, onGround: true, airSupply: 300 },
    { x: 1, y: 64, z: 0 },
    {
      items: [{ name: 'iron_pickaxe', type: mcData.itemsByName.iron_pickaxe.id, count: 1, slot: 36 }],
      held: { name: 'iron_pickaxe', type: mcData.itemsByName.iron_pickaxe.id, count: 1, slot: 36 },
      effects: {},
      helmetEffects: {},
    },
    { requirePick: true, allowSlowDig: false }
  );

  // iron_block (hardness 5.0) with iron pickaxe underwater without Aqua Affinity takes 6250ms (>6000ms)
  assert.equal(res.ok, false, 'grounded underwater slow-dig (>6000ms) without Aqua Affinity must be blocked');
  assert.equal(res.reason, 'underwater_slow_dig');
});

test('Wave 1 #3: WindowTransport.inventoryEvidence waits for inbound server packet before firing -999 syncEvidence', async () => {
  const driver = new EventEmitter();
  const bot = new EventEmitter();
  let syncCalls = 0;
  const transport = new WindowTransport(driver);
  transport.syncEvidence = async () => {
    syncCalls++;
  };

  let arrived = false;
  setTimeout(() => {
    arrived = true;
    driver.emit('inventoryReceipt');
  }, 15);

  const ok = await transport.inventoryEvidence(
    {
      op: { bot, signal: new AbortController().signal, guard: () => {}, deadline: Date.now() + 2000 },
      window: { id: 0 },
      valid: () => true,
      initialized: () => true,
      cursor: () => null,
    },
    () => arrived
  );

  assert.equal(ok, true, 'inventoryEvidence must resolve true once inbound inventoryReceipt arrives');
  assert.equal(syncCalls, 0, 'inventoryEvidence must NOT fire syncEvidence (-999) when inbound packet arrives within wait window');
});
