import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';

import { WorldQuery } from '../../dist/body/world-query/index.js';
import { classifyBlockExposure } from '../../dist/body/world-query/exposure-filter.js';
import { TacticalContext } from '../../dist/body/world/tactical-context.js';
import { TerrainView } from '../../dist/body/navigation/terrain.js';
import { WorldGeometry } from '../../dist/body/navigation/work-geometry.js';
import { PickupController } from '../../dist/body/inventory/pickup.js';
import { createHelpers } from '../../dist/runner/playbooks/helpers.js';
import { run as runGather } from '../../dist/runner/playbooks/gather.js';

import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const minecraftData = require('minecraft-data');
const mcData = minecraftData('1.20.1');

test('V7-C1 | WorldQuery tags block matches with exposure (open_air | open_water | buried)', () => {
  assert.equal(typeof classifyBlockExposure, 'function');
  const cells = new Map([
    // Dry exposed iron ore at (2, 64, 0) next to air at (1, 64, 0)
    ['2,64,0', { name: 'iron_ore', boundingBox: 'block' }],
    ['3,64,0', { name: 'stone', boundingBox: 'block' }],
    ['2,65,0', { name: 'stone', boundingBox: 'block' }],
    ['2,63,0', { name: 'stone', boundingBox: 'block' }],
    ['2,64,1', { name: 'stone', boundingBox: 'block' }],
    ['2,64,-1', { name: 'stone', boundingBox: 'block' }],
    // Water-only exposed iron ore at (5, 64, 0)
    ['5,64,0', { name: 'iron_ore', boundingBox: 'block' }],
    ['4,64,0', { name: 'water', boundingBox: 'empty' }],
    ['6,64,0', { name: 'stone', boundingBox: 'block' }],
    ['5,65,0', { name: 'stone', boundingBox: 'block' }],
    ['5,63,0', { name: 'stone', boundingBox: 'block' }],
    ['5,64,1', { name: 'stone', boundingBox: 'block' }],
    ['5,64,-1', { name: 'stone', boundingBox: 'block' }],
    // Fully buried iron ore at (8, 64, 0)
    ['8,64,0', { name: 'iron_ore', boundingBox: 'block' }],
    ['7,64,0', { name: 'stone', boundingBox: 'block' }],
    ['9,64,0', { name: 'stone', boundingBox: 'block' }],
    ['8,65,0', { name: 'stone', boundingBox: 'block' }],
    ['8,63,0', { name: 'stone', boundingBox: 'block' }],
    ['8,64,1', { name: 'stone', boundingBox: 'block' }],
    ['8,64,-1', { name: 'stone', boundingBox: 'block' }],
  ]);
  const bot = {
    entity: { position: new Vec3(0.5, 64, 0.5) },
    registry: mcData,
    cells,
    blockAt: (p) => cells.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) ?? { name: 'air', boundingBox: 'empty' },
  };
  const wq = new WorldQuery({ bot, mcData });
  const results = wq.findBlocksSync({ names: ['iron_ore'], radius: 12, limit: 10, cluster: false });
  const byX = new Map(results.map((r) => [r.pos.x, r]));
  assert.equal(byX.get(2)?.exposure, 'open_air');
  assert.equal(byX.get(5)?.exposure, 'open_water');
  assert.equal(byX.get(8)?.exposure, 'buried');
});

test('V7-C2 | TacticalContext scans [-4..4] x [-2..3], uses dig 4.5m reach, and isolates ore slots from general find cache', () => {
  const terrain = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (x === 4 && y === 62 && z === 0) return 'diamond_ore';
      if (x === 0 && y === 67 && z === 0) return 'coal_ore';
      if (y <= 61) return 'stone';
      if (x === 0 && y === 63 && z === 0) return 'stone';
      return 'air';
    },
  }).cached();
  const tc = new TacticalContext();
  // General mc.find for chests should not wipe remembered ores
  tc.rememberTargets([{ block: 'iron_ore', pos: { x: 2, y: 64, z: 0 } }], { x: 0.5, y: 64, z: 0.5 });
  tc.rememberTargets([{ block: 'chest', pos: { x: 3, y: 64, z: 0 } }], { x: 0.5, y: 64, z: 0.5 });
  assert.ok(tc.oreTargets?.some((t) => t.block === 'iron_ore'), 'general find must not overwrite remembered ore targets');

  tc.sample({
    epoch: 1,
    dimension: 'overworld',
    now: 1000,
    entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0, onGround: true, width: 0.6, height: 1.8, eyeHeight: 1.62 },
    terrain,
    world: null,
    query: null,
    ledger: { slots: new Map() },
    data: { itemsByName: {} },
    revision: 1,
  });
  assert.ok(tc.frame.targets.some((t) => t.block === 'diamond_ore' && t.pos.x === 4 && t.pos.y === 62), 'should detect ore at dx=4, dy=-2');
  assert.ok(tc.frame.targets.some((t) => t.block === 'coal_ore' && t.pos.y === 67), 'should detect ore at dy=+3');
  const coal = tc.frame.targets.find((t) => t.block === 'coal_ore');
  assert.equal(coal?.state, 'visible', 'coal ore within 4.5m dig reach must be marked visible');
});

test('V7-C3 | WorldGeometry.hit samples 0.12/0.88 edge strips to defeat corner occlusion', () => {
  // Corner wall at (1, 65, 0) blocks center/0.25/0.75 of (2, 65, 0) west face from eye at (0.5, 65.62, 0.9),
  // but the z=0.88 edge strip on the west face of (2, 65, 0) has a clean ray!
  const terrain = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (y <= 63) return 'stone';
      if (x === 2 && y === 65 && z === 0) return 'iron_ore';
      // Wall at (1, 65, 0) only covers z in [0, 0.78] (simulate partial occlusion with neighbor block at (1,65,0) shifted? Use full block at (1,65,0) and stand at (0.5,64,1.35))
      if (x === 1 && y === 65 && z === 0) return 'stone';
      return 'air';
    },
  }).cached();
  const geom = new WorldGeometry(terrain);
  // Standing at (0.2, 64, 1.35), eye=(0.2, 65.62, 1.35): looking at (2, 65, 0) west face x=2, z=0.88 passes through z=1.11 at x=1 (in (1,65,1) air),
  // while z=0.75 passes through z=1.01 -> let's pick exact eye where z=0.75 hits (1,65,0) (z<1.0) and z=0.88 clears (z>1.0):
  // At x=1, t = (1 - 0.2)/(2 - 0.2) = 0.8/1.8 = 0.444. At x=1.0, z_ray = z_eye + 0.444*(z_face - z_eye).
  // Wait: the corner of (1,65,0) is at x=2, z=1! At x=2.0, z_ray = z_face! At x=1.999, if z_eye=1.2 and z_face=0.88:
  // Actually any ray from z_eye > 1 to x=2, z_face < 1 enters x < 2 at z < 1 (inside (1,65,0))!
  // Instead, occluder at (1, 65, 1) with target at (2, 65, 0) and eye at (0.2, 65.62, 1.15):
  // Ray to south face (z=1) of (2, 65, 0): hits at z=1, x in [2.0, 3.0].
  // At z=1: x_ray(z=1) = 0.2 + ((1 - 1.15)/(1 - 1.15))*(x_face - 0.2) = x_face.
  // Ray to west face (x=2) doesn't hit (1,65,1), let's test south face (z=1) with occluder at (1, 65, 2) or (2, 65, 1)!
  // Occluder at (1, 65, 1): ray from eye=(0.8, 65.62, 1.8) to (2, 65, 0) south face (z=1, x=2.88):
  // At x=2 (leaving x=1..2): t = (2 - 0.8)/(2.88 - 0.8) = 1.2/2.08 = 0.577 -> z = 1.8 - 0.577*0.8 = 1.338 (inside (1,65,1)!)
  // Flip it: eye=(2.95, 65.62, 2.2), occluder at (2, 65, 1) — no, occluder at (1, 65, 1) blocks x=2.25 on south face of (2,65,0) from eye=(0.5, 65.62, 1.5)?
  // Eye=(1.2, 65.62, 2.5), occluder=(1, 65, 1) [x in 1..2, z in 1..2], target=(2, 65, 0) south face z=1:
  // At z=2 (entering z=1..2): t = (2 - 2.5)/(1 - 2.5) = 1/3.
  // For x_face = 2.5 (center): x(z=2) = 1.2 + (1/3)*1.3 = 1.633 (in [1,2] -> HIT occluder).
  // For x_face = 2.75: x(z=2) = 1.2 + (1/3)*1.55 = 1.716 (HIT occluder).
  // Use eye=(1.55, 65.62, 2.5):
  // x_face = 2.75 -> x(z=2) = 1.55 + (1/3)*1.20 = 1.95 (HIT occluder!).
  // x_face = 2.88 -> x(z=2) = 1.55 + (1/3)*1.33 = 1.993 (still < 2). Use eye=(1.60, 65.62, 2.5):
  // x_face = 2.75 -> x(z=2) = 1.60 + (1/3)*1.15 = 1.983 < 2.0 (OCCLUDED!).
  // x_face = 2.88 -> x(z=2) = 1.60 + (1/3)*1.28 = 2.027 > 2.0 (CLEAR!!).
  const cornerTerrain = new TerrainView({
    rawBlock: ({ x, y, z }) => {
      if (y <= 63) return 'stone';
      if (x === 2 && y === 65 && z === 0) return 'iron_ore';
      if (x === 1 && y === 65 && z === 1) return 'stone';
      return 'air';
    },
  }).cached();
  const cornerGeom = new WorldGeometry(cornerTerrain);
  const hit = cornerGeom.hit('dig', { feet: { x: 1.60, y: 64, z: 2.5 }, eyeHeight: 1.62 }, { x: 2, y: 65, z: 0 });
  assert.ok(hit, '0.88 edge-strip sample must find clear corner ray when center and 0.75 are occluded');
});

test('V7-C4 | PickupController wakes on entity_metadata and never breaks blocks in safe/idle/recoverDrops', async () => {
  const bot = new EventEmitter();
  bot._client = new EventEmitter();
  bot.entity = { id: 1, position: new Vec3(0.5, 64, 0.5), width: 0.6, height: 1.8 };
  bot.entities = {};
  bot.inventory = { slots: new Array(46).fill(null) };
  bot.registry = {
    supportFeature: () => 8,
    itemsByName: { raw_iron: { id: 10, name: 'raw_iron', stackSize: 64 } },
    items: { 10: { id: 10, name: 'raw_iron', stackSize: 64 } },
  };

  let metadataAttached = false;
  let pickedUp = false;
  const ctrl = new PickupController({
    getBot: () => bot,
    getSession: () => ({ trackedDrops: new Map(), excludedDropIds: new Set(), entitySpawnKeys: new Map() }),
    getLedger: () => ({ slots: new Map(), count: () => 0 }),
    getData: () => bot.registry,
    getTerrain: () => new TerrainView({ rawBlock: ({ y }) => (y <= 63 ? 'stone' : 'air') }).cached(),
    runNavigation: async (_goal, routeSpec) => {
      // Verify recoverDrops/safe/idle never permits breaking
      assert.equal(routeSpec.maxBreak, 0);
      pickedUp = true;
      bot._client.emit('collect', { collectorEntityId: 1, collectedEntityId: 99, pickupItemCount: 1 });
      delete bot.entities[99];
      return { reached: true, pos: { x: 0.5, y: 64, z: 0.5 }, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
    },
  });

  // Spawn drop WITHOUT item metadata yet; send entity_metadata 40ms later
  bot.entities[99] = { id: 99, name: 'item', position: new Vec3(2.5, 64, 0.5), metadata: [] };
  setTimeout(() => {
    metadataAttached = true;
    bot.entities[99].metadata = [null, null, null, null, null, null, null, null, { present: true, itemId: 10, itemCount: 1, name: 'raw_iron' }];
    bot.entities[99].getDroppedItem = () => ({ name: 'raw_iron', count: 1, type: 10 });
    bot._client.emit('entity_metadata', { entityId: 99 });
  }, 40);

  const res = await ctrl.pickup(
    { origin: { x: 0.5, y: 64, z: 0.5 }, radius: 5, items: ['raw_iron'], waitForSpawnMs: 400, timeoutMs: 800, recoverDrops: true, routeSpec: { mode: 'wilderness', maxBreak: 2 } },
    { guard() {}, signal: new AbortController().signal }
  );
  assert.equal(metadataAttached, true);
  assert.equal(pickedUp, true);
  assert.ok(res.collected || res.obtained >= 0);
});

test('V7-C5 | gather source removes phantom unstable_dig_stance, fixes clusterFailReasons, and keeps 14m tail sweep', () => {
  const gatherSrc = fs.readFileSync(path.resolve('src/runner/playbooks/gather.js'), 'utf8');
  assert.equal(gatherSrc.includes('unstable_dig_stance'), false, 'phantom reason unstable_dig_stance must be removed');
  assert.equal(gatherSrc.includes('params.workY ?? snap.pos.y'), false, 'must use local workY instead of stale params.workY');
  assert.equal(gatherSrc.includes("lastReason === 'no_stance') ? 6 : undefined"), false, 'must not shrink tail sweep radius to 6');
  assert.ok(gatherSrc.includes('findPeelChain'), 'gather.js must wire findPeelChain for occluded ore peeling');

  const coreSrc = fs.readFileSync(path.resolve('src/runner/playbooks/core-helpers.js'), 'utf8');
  assert.equal(coreSrc.includes('opts.timeoutMs ?? 3500'), false, 'sweepDrops default timeoutMs must be >= 8000ms');
});
