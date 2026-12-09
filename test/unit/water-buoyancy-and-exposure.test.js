import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const mcData = require('minecraft-data')('1.20.1');

import { ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../dist/contracts/index.js';
import { Goals, TerrainView } from '../../dist/body/navigation/index.js';
import { tickSurfaceBuoyancy } from '../../dist/body/navigation/water-buoyancy.js';
import { treadWaterSurface } from '../../dist/body/navigation/water-locomotion.js';
import { installDig763 } from '../../dist/body/protocol/dig-763.js';
import { runSelectedVitalExit } from '../../dist/body/reflex/vital-exit-runner.js';
import { DigAndPlaceDriver } from '../../dist/body/v5/dig-and-place-driver.js';
import { quoteDig } from '../../dist/body/world/work-quote.js';
import { WorldQuery } from '../../dist/body/world-query/index.js';
import { ScriptRunner } from '../../dist/runner/index.js';

function makeTerrain(cells) {
  const blockAt = (pos) => {
    const k = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
    const spec = cells.get(k);
    if (spec === null) return null;
    const name = typeof spec === 'string' ? spec : (spec?.name ?? 'air');
    const def = mcData.blocksByName[name];
    return {
      name,
      position: { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) },
      stateId: def?.defaultState ?? 0,
      hardness: def?.hardness ?? 1.5,
      diggable: name !== 'air' && name !== 'water' && name !== 'bedrock',
      boundingBox: name === 'air' || name === 'water' || name === 'bubble_column' ? 'empty' : 'block',
      shapes: name === 'air' || name === 'water' || name === 'bubble_column' ? [] : [[0, 0, 0, 1, 1, 1]],
      properties: typeof spec === 'object' && spec?.properties ? spec.properties : {},
    };
  };
  const body = {
    epoch: 1,
    dimension: () => 'overworld',
    blockAt,
    observedBlock: blockAt,
    isFullBlock: (n) => n !== 'air' && n !== 'water' && n !== 'bubble_column',
    verifier: { isWriteLocked: () => false, isUncertain: () => false },
  };
  return { terrain: new TerrainView(body), body };
}

test('Batch 1.1: tickSurfaceBuoyancy floats in deep water, exempts 1-block shallow wading, and yields to stopLatch/combat/window', () => {
  const cells = new Map();
  for (let x = -2; x <= 2; x++) {
    for (let z = -2; z <= 2; z++) {
      for (let y = 58; y <= 65; y++) {
        cells.set(`${x},${y},${z}`, y === 58 ? 'stone' : y <= 62 ? 'water' : 'air');
      }
    }
  }
  const { terrain } = makeTerrain(cells);
  const controls = new Map();
  const bot = {
    entity: { position: { x: 0.5, y: 61.5, z: 0.5 }, velocity: { x: 0, y: -0.05, z: 0 }, onGround: false, eyeHeight: 1.62, width: 0.6, height: 1.8 },
    setControlState: (k, v) => controls.set(k, v),
  };
  const session = { ended: false, navActive: false, buoyancyOwnsJump: false, buoyancyAllowedDuringDig: false };
  const driver = { session, stopLatch: { halted: false }, terrain: () => terrain, _activeHold: null };

  tickSurfaceBuoyancy(driver, session, bot);
  assert.equal(session.buoyancyOwnsJump, true);
  assert.equal(controls.get('jump'), true);

  // Stop latch releases owned jump immediately
  driver.stopLatch.halted = true;
  tickSurfaceBuoyancy(driver, session, bot);
  assert.equal(session.buoyancyOwnsJump, false);
  assert.equal(controls.get('jump'), false);

  // 1-block shallow wading (onGround=true, eye breathable) must NOT hold jump
  driver.stopLatch.halted = false;
  bot.entity.position = { x: 0.5, y: 62.0, z: 0.5 };
  bot.entity.onGround = true;
  bot.entity.velocity = { x: 0, y: 0, z: 0 };
  tickSurfaceBuoyancy(driver, session, bot);
  assert.equal(session.buoyancyOwnsJump, false);
  assert.equal(controls.get('jump'), false);

  // Magma downward bubble column must release jump
  bot.entity.onGround = false;
  bot.entity.position = { x: 0.5, y: 61.5, z: 0.5 };
  cells.set('0,61,0', { name: 'bubble_column', properties: { drag: true } });
  cells.set('0,58,0', 'magma_block');
  tickSurfaceBuoyancy(driver, session, bot);
  assert.equal(session.buoyancyOwnsJump, false);
});

test('Batch 1.2: vital-exit-runner & treadWaterSurface hand off keepWaterBuoyancy in open water', async () => {
  const cells = new Map();
  for (let x = -2; x <= 2; x++) {
    for (let z = -2; z <= 2; z++) {
      for (let y = 58; y <= 66; y++) {
        cells.set(`${x},${y},${z}`, y === 58 ? 'stone' : y <= 62 ? 'water' : 'air');
      }
    }
  }
  const { terrain } = makeTerrain(cells);
  const clearCalls = [];
  const motion = {
    t: terrain,
    entity: { position: { x: 0.5, y: 62.2, z: 0.5 }, velocity: { x: 0, y: 0, z: 0 } },
    feet: { x: 0.5, y: 62.2, z: 0.5 },
    bot: { jumpQueued: false },
    ex: {
      now: () => 0,
      guard: () => {},
      control: () => {},
      tick: async () => {},
      clear: (opts) => clearCalls.push(opts ?? null),
    },
    waterCell: () => ({ x: 0, y: 62, z: 0 }),
    eye: () => ({ x: 0.5, y: 63.82, z: 0.5 }),
    oxygenLevel: () => 20,
    airSupply: () => 300,
    stance: () => ({ x: 0, y: 62, z: 0 }),
    travel: async () => false,
    drowningPaths: () => ({ air: [] }),
  };
  const treadRes = await treadWaterSurface(motion, 1000, { isStableWaterExit: () => false });
  assert.equal(treadRes.recovered, true);
  assert.deepEqual(clearCalls.at(-1), { keepWaterBuoyancy: true, descend: false });

  const controls = new Map();
  const bot = {
    entity: { position: { x: 0.5, y: 62.1, z: 0.5 }, velocity: { x: 0, y: 0, z: 0 }, onGround: false, isInWater: true, width: 0.6, height: 1.8, eyeHeight: 1.62 },
    game: { dimension: 'overworld' },
    health: 20,
    oxygenLevel: 4,
    airSupply: 60,
    entities: {},
    physics: { simulatePlayer: () => {} },
    setControlState: (k, v) => controls.set(k, v),
    clearControlStates: () => controls.clear(),
  };
  const session = { ended: false, navActive: false, buoyancyOwnsJump: false };
  const driver = { epoch: 1, stopGeneration: 0, session, stopLatch: { halted: false } };
  const ac = new AbortController();
  const res = await runSelectedVitalExit(
    driver,
    { terrain, bot, body: { epoch: 1, session, stopLatch: driver.stopLatch }, now: () => performance.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)), controls: { control: () => {}, clear: () => {} } },
    { escape: 'drowning', vitalPlan: { category: 'open_water_surface', exitKey: '0,62,0', route: [] } },
    { mode: 'safe', maxBreak: 0, maxPlace: 0 },
    { bot, epoch: 1, signal: ac.signal, guard: () => {}, timeoutMs: 300 },
  );
  assert.equal(res.status, 'progress');
  assert.equal(session.navActive, false);
  assert.equal(session.buoyancyOwnsJump, true);
  assert.equal(controls.get('jump'), true);
});

test('Batch 1.3: quoteDig prefers elevated dry shore over seabed, blocks wood/stone underwater slow dig, and Goals.reachFace rejects submerged seabed', () => {
  const cells = new Map();
  for (let x = -3; x <= 3; x++) {
    for (let z = -3; z <= 3; z++) {
      for (let y = 59; y <= 67; y++) {
        if (y === 59) cells.set(`${x},${y},${z}`, 'stone');
        else if (y <= 62) cells.set(`${x},${y},${z}`, 'water');
        else cells.set(`${x},${y},${z}`, 'air');
      }
    }
  }
  // Target stone at (0,63,0), dry shore bank at (2,63,0) -> feet y=64
  cells.set('0,63,0', 'stone');
  cells.set('2,63,0', 'stone');
  const { terrain } = makeTerrain(cells);
  const woodenPick = { name: 'wooden_pickaxe', type: mcData.itemsByName.wooden_pickaxe.id, count: 1, slot: 36 };
  const qDry = quoteDig(
    terrain,
    { feet: { x: 0.5, y: 61.5, z: 1.5 }, eyeHeight: 1.62, onGround: false, airSupply: 300, oxygenLevel: 20 },
    { x: 0, y: 63, z: 0 },
    { items: [woodenPick], held: woodenPick, effects: {}, helmetEffects: [] },
    { requirePick: true },
  );
  assert.equal(qDry.ok, true);
  assert.equal(qDry.stance?.grounded, true);
  assert.equal(qDry.stance?.submerged, false);

  // Without dry shore, underwater wooden pickaxe on stone (5.75s) must be blocked as underwater_slow_dig
  cells.set('2,63,0', 'air');
  const qSlow = quoteDig(
    terrain,
    { feet: { x: 0.5, y: 60.0, z: 1.5 }, eyeHeight: 1.62, onGround: true, airSupply: 300, oxygenLevel: 20 },
    { x: 0, y: 63, z: 0 },
    { items: [woodenPick], held: woodenPick, effects: {}, helmetEffects: [] },
    { requirePick: true, autoApproach: false },
  );
  assert.equal(qSlow.ok, false);
  assert.equal(qSlow.reason, 'underwater_slow_dig');

  // Goals.reachFace rejects grounded-but-submerged stance when allowSubmergedDig !== true
  const goal = Goals.reachFace([{ x: 0, y: 63, z: 0 }], 'dig', terrain);
  assert.equal(goal.heuristic({ x: 0, y: 60, z: 1 }) > 0 || goal.isEnd({ x: 0, y: 60, z: 1 }, terrain), false);
});

test('Batch 1.4: dig763 cancels on mid-dig submergence and DigAndPlaceDriver.digAt retries or returns structured blocked receipt', async () => {
  const bot = new EventEmitter();
  let eyeBlock = { name: 'air', stateId: 0 };
  let digMs = 400;
  const packets = [];
  bot.entity = { position: { x: 0.5, y: 64, z: 0.5 }, onGround: true, eyeHeight: 1.62 };
  bot.game = { dimension: 'overworld' };
  bot.heldItem = { name: 'wooden_pickaxe', type: mcData.itemsByName.wooden_pickaxe.id, slot: 36 };
  bot._client = { write: (name, payload) => { packets.push({ name, payload }); return true; }, on: () => {}, off: () => {} };
  bot.lookAt = async () => {};
  bot.swingArm = () => {};
  const ctrl = installDig763(bot, { confirmTimeoutMs: 500 });
  bot._getBlockAtEyeLevel = () => eyeBlock;
  bot.digTime = () => digMs;

  const block = { name: 'stone', position: { x: 1, y: 64, z: 0 }, stateId: 1, hardness: 1.5, diggable: true };
  const digPromise = bot.dig(block, 'ignore', { x: -1, y: 0, z: 0 }, { maxMidDigMs: 3500 });
  setTimeout(() => {
    eyeBlock = { name: 'water', stateId: 34 };
    digMs = 5750;
  }, 20);
  await assert.rejects(digPromise, (err) => err?.code === E.INTERRUPTED && err?.details?.effects === FX.CONFIRMED && err?.details?.rawReason === 'submerged_mid_dig');
  assert.ok(packets.some((p) => p.name === 'block_dig' && p.payload?.status === 1));
  ctrl.destroy();

  // DigAndPlaceDriver.digAt converts persistent submerged_mid_dig into structured blocked receipt
  const { terrain } = makeTerrain(new Map([['1,64,0', 'stone'], ['0,63,0', 'stone'], ['0,64,0', 'air'], ['0,65,0', 'air']]));
  let cutCalls = 0;
  const fakeBot = {
    entity: { position: { x: 0.5, y: 64, z: 0.5 }, onGround: true, eyeHeight: 1.62 },
    game: { dimension: 'overworld' },
    heldItem: { name: 'wooden_pickaxe', type: mcData.itemsByName.wooden_pickaxe.id, slot: 36 },
    entities: {},
    registry: mcData,
  };
  const fakeDriver = {
    epoch: 1,
    session: { bot: fakeBot, activeDigKeys: new Map(), foregroundAnchors: [] },
    data: mcData,
    ledger: { item: () => fakeBot.heldItem },
    verifier: { verifyDig: async (_cfg, fn) => fn(block) },
    terrain: () => terrain,
    rawBlock: (p) => (p.x === 1 && p.y === 64 && p.z === 0 ? block : { name: 'air', position: p, stateId: 0, diggable: false }),
    authoritativeCount: () => 0,
    authoritativeItems: () => [fakeBot.heldItem],
    operation: async (_ctx, fn) => fn({ bot: fakeBot, signal: new AbortController().signal, guard: () => {}, epoch: 1 }),
  };
  const dad = new DigAndPlaceDriver(fakeDriver);
  dad.approachBlock = async () => ({ ok: true, witness: { hit: { point: { x: 1, y: 64.5, z: 0.5 }, normal: { x: -1, y: 0, z: 0 } } } });
  dad.cutBlock = async () => {
    cutCalls++;
    const err = new Error('mid dig submerged');
    err.code = E.INTERRUPTED;
    err.details = { dispatch: 'sent', effects: FX.CONFIRMED, reason: 'aborted_clean', rawReason: 'submerged_mid_dig' };
    throw err;
  };
  const digRes = await dad.digAt({ x: 1, y: 64, z: 0 }, { autoApproach: true }, () => {});
  assert.equal(cutCalls, 2);
  assert.equal(digRes.status, 'blocked');
  assert.equal(digRes.reason, 'submerged_mid_dig');
  assert.equal(digRes.effects, FX.CONFIRMED);
});

test('Batch 1.5: WorldQuery open_air excludes water in mock & chunk, classifyBlockExposureDetail scans all 6 faces, and survey/gather sort dry-first', async (t) => {
  const cells = new Map([
    ['0,64,0', 'stone'], ['0,63,0', 'stone'], ['0,65,0', 'air'], ['0,66,0', 'air'],
    // Wet ore underwater at (3,60,0)
    ['3,60,0', 'iron_ore'], ['3,61,0', 'water'], ['3,59,0', 'stone'], ['2,60,0', 'stone'], ['4,60,0', 'stone'], ['3,60,1', 'stone'], ['3,60,-1', 'stone'],
    // Mixed dry+water vein at (6,64,0) and (6,64,1): (6,64,0) touches water at (6,64,-1) and air above; (6,64,1) is pure dry
    ['6,64,0', 'iron_ore'], ['6,65,0', 'air'], ['6,64,-1', 'water'], ['6,63,0', 'stone'], ['5,64,0', 'stone'], ['7,64,0', 'stone'],
    ['6,64,1', 'iron_ore'], ['6,65,1', 'air'], ['6,63,1', 'stone'], ['5,64,1', 'stone'], ['7,64,1', 'stone'], ['6,64,2', 'stone'],
  ]);
  const bot = { entity: { position: { x: 0.5, y: 64, z: 0.5 } }, game: { dimension: 'overworld', minY: -64, height: 384 }, cells };
  const wq = new WorldQuery({ bot, mcData });

  const openAir = wq.findBlocksSync({ names: ['iron_ore'], radius: 12, exposedOnly: 'open_air' });
  assert.equal(openAir.some((m) => m.pos.x === 3 && m.pos.y === 60), false, 'open_air must exclude underwater ore');
  const openFace = wq.findBlocksSync({ names: ['iron_ore'], radius: 12, exposedOnly: 'open_face' });
  assert.equal(openFace.some((m) => m.pos.x === 3 && m.pos.y === 60), true, 'open_face keeps underwater ore');

  const detail = openAir.find((m) => m.pos.x === 6 && m.pos.z === 0);
  assert.ok(detail, 'water-adjacent open_air block must remain discoverable');
  assert.equal(detail.exposure, 'open_air');
  assert.equal(detail.waterAdjacent, true);
  assert.equal(detail.waterAbove, false);

  const clustered = wq.findBlocksSync({ names: ['iron_ore'], radius: 12, cluster: true });
  const dryCluster = clustered.find((c) => c.samplePos.x === 6);
  assert.ok(dryCluster);
  assert.equal(dryCluster.samplePos.z, 1, 'cluster picker must prefer pure dry member over water-adjacent member');
  assert.equal(dryCluster.waterAdjacent, false);

  // Real chunk path test for open_air
  const stoneId = mcData.blocksByName.stone.defaultState;
  const oreId = mcData.blocksByName.iron_ore.defaultState;
  const waterId = mcData.blocksByName.water.defaultState;
  const airId = mcData.blocksByName.air.defaultState;
  const makeSection = (sy) => ({
    palette: [airId, stoneId, oreId, waterId],
    data: {
      palette: [airId, stoneId, oreId, waterId],
      get: (idx) => {
        const lx = idx & 15, lz = (idx >> 4) & 15, ly = (idx >> 8) & 15;
        const wy = -64 + sy * 16 + ly;
        if (lx === 2 && wy === 64 && lz === 0) return oreId;
        if (lx === 2 && wy === 65 && lz === 0) return waterId;
        if (lx === 5 && wy === 64 && lz === 0) return oreId;
        if (lx === 5 && wy === 65 && lz === 0) return airId;
        return wy <= 64 ? stoneId : airId;
      },
    },
  });
  const col = {
    minY: -64,
    sections: Array.from({ length: 24 }, (_, sy) => makeSection(sy)),
  };
  const realBot = {
    entity: { position: { x: 0.5, y: 65, z: 0.5 } },
    game: { dimension: 'overworld', minY: -64, height: 384 },
    world: { getColumn: (cx, cz) => (cx === 0 && cz === 0 ? col : null) },
  };
  const realWq = new WorldQuery({ bot: realBot, mcData });
  const chunkAir = realWq.findBlocksSync({ names: ['iron_ore'], radius: 10, exposedOnly: 'open_air' });
  assert.deepEqual(chunkAir.map((m) => m.pos), [{ x: 5, y: 64, z: 0 }]);

  // survey & gather dry-first ordering + aquatic exemption
  const runnerSurvey = new ScriptRunner({ wallMs: 5000 });
  t.after(() => runnerSurvey.close());
  const calls = [];
  const surveyRun = await runnerSurvey.run({ playbook: 'survey', params: { kind: 'ores', targets: ['iron_ore'], cluster: false } }, (id, args) => {
    calls.push({ id, args });
    if (id === 'mc.observe') return { pos: { x: 0.5, y: 65, z: 0.5 }, inventory: {}, equipment: {} };
    if (id === 'mc.find') {
      if (args.exposedOnly === 'open_air') return [];
      return [
        { block: 'iron_ore', pos: { x: 2, y: 64, z: 0 }, distance: 2, exposure: 'open_water', waterAdjacent: true, waterAbove: true },
        { block: 'iron_ore', pos: { x: 8, y: 64, z: 0 }, distance: 8, exposure: 'open_air', waterAdjacent: false, waterAbove: false },
      ];
    }
    return {};
  });
  const surveyRes = surveyRun.returned;
  assert.equal(calls.find((c) => c.id === 'mc.find')?.args.exposedOnly, 'open_air');
  assert.equal(surveyRes.dryExhausted, true);
  assert.equal(surveyRes.candidates[0].pos.x, 8);

  const kelpCalls = [];
  await runnerSurvey.run({ playbook: 'survey', params: { kind: 'ores', targets: ['kelp'], cluster: false } }, (id, args) => {
    kelpCalls.push({ id, args });
    if (id === 'mc.observe') return { pos: { x: 0.5, y: 65, z: 0.5 }, inventory: {}, equipment: {} };
    if (id === 'mc.find') return [{ block: 'kelp', pos: { x: 2, y: 62, z: 0 }, distance: 2, exposure: 'open_water' }];
    return {};
  });
  assert.equal(kelpCalls.find((c) => c.id === 'mc.find')?.args.exposedOnly, 'open_face');
});
