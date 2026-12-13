import test from 'node:test';
import assert from 'node:assert/strict';
import minecraftData from 'minecraft-data';

import { ERROR_CODES as E } from '#dist/contracts/index.js';
import { AutonomyStack, AUTONOMY_TIERS } from '#dist/body/autonomy-stack.js';
import { TerrainView } from '#dist/body/navigation/index.js';
import { admitDigWithQuote } from '#dist/body/navigation/dig-admission.js';
import { runSelectedVitalExit } from '#dist/body/reflex/vital-exit-runner.js';
import { executeMove } from '#dist/body/v5/move-executor.js';
import { quoteDig } from '#dist/body/world/work-quote.js';

const mcData = minecraftData('1.20.1');

function makeTerrainFromMap(cells) {
  const blockAt = (pos) => {
    const k = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
    const spec = cells.get(k);
    if (spec === null) return null;
    const name = typeof spec === 'string' ? spec : (spec?.name ?? 'stone');
    const def = mcData.blocksByName[name];
    return {
      name,
      position: { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) },
      stateId: def?.defaultState ?? 1,
      hardness: def?.hardness ?? 1.5,
      diggable: name !== 'air' && name !== 'water' && name !== 'bedrock',
      boundingBox: name === 'air' || name === 'water' ? 'empty' : 'block',
      shapes: name === 'air' || name === 'water' ? [] : [[0, 0, 0, 1, 1, 1]],
      properties: typeof spec === 'object' && spec?.properties ? spec.properties : {},
    };
  };
  const body = {
    epoch: 1,
    dimension: () => 'overworld',
    blockAt,
    observedBlock: (p) => blockAt(p),
    isFullBlock: (n) => n !== 'air' && n !== 'water' && n !== 'cobweb',
    verifier: { isWriteLocked: () => false, isUncertain: () => false },
  };
  return { terrain: new TerrainView(body), body };
}

test('W2-1: Fail-Closed breath safety rejects no-exit, unloaded eye chunk, missing airSupply, and no_op null-air refuge bypass', () => {
  const sealedCells = new Map();
  for (let x = -3; x <= 3; x++) {
    for (let z = -3; z <= 3; z++) {
      for (let y = 20; y <= 26; y++) {
        const isWall = Math.abs(x) === 3 || Math.abs(z) === 3 || y === 20 || y >= 25;
        sealedCells.set(`${x},${y},${z}`, isWall ? 'stone' : 'water');
      }
    }
  }
  const { terrain: sealedTerrain } = makeTerrainFromMap(sealedCells);
  const ironPick = { name: 'iron_pickaxe', type: mcData.itemsByName.iron_pickaxe.id, count: 1, slot: 36, enchants: [{ name: 'aqua_affinity', lvl: 1 }] };
  const helmetAqua = [{ name: 'aqua_affinity', lvl: 1 }];

  const sealedQuote = quoteDig(
    sealedTerrain,
    { feet: { x: 0.5, y: 21, z: 0.5 }, eyeHeight: 1.62, onGround: true, airSupply: 180 },
    { x: 1, y: 21, z: 0 },
    { items: [ironPick], held: ironPick, effects: {}, helmetEffects: helmetAqua },
    { allowSlowDig: true },
  );
  assert.equal(sealedQuote.ok, false, `submerged dig with no air exit must be rejected Fail-Closed, got ${JSON.stringify(sealedQuote)}`);

  const openWaterCells = new Map();
  for (let x = -2; x <= 2; x++) {
    for (let z = -2; z <= 2; z++) {
      for (let y = 59; y <= 65; y++) {
        openWaterCells.set(`${x},${y},${z}`, y === 59 ? 'stone' : y <= 63 ? 'water' : 'air');
      }
    }
  }
  openWaterCells.set('1,60,0', 'dirt');
  const { terrain: openTerrain } = makeTerrainFromMap(openWaterCells);
  const missingAirQuote = quoteDig(
    openTerrain,
    { feet: { x: 0.5, y: 60, z: 0.5 }, eyeHeight: 1.62, onGround: true, airSupply: null, oxygenLevel: null },
    { x: 1, y: 60, z: 0 },
    { items: [ironPick], held: ironPick, effects: {}, helmetEffects: helmetAqua },
    { allowSlowDig: true },
  );
  assert.equal(missingAirQuote.ok, false, `submerged dig with missing airSupply/oxygenLevel must fail closed, got ${JSON.stringify(missingAirQuote)}`);

  const unloadedCells = new Map(openWaterCells);
  unloadedCells.set('0,61,0', null);
  const { terrain: unloadedTerrain } = makeTerrainFromMap(unloadedCells);
  const unloadedAdmit = admitDigWithQuote({
    terrain: unloadedTerrain,
    pose: { feet: { x: 0.5, y: 60, z: 0.5 }, eyeHeight: 1.62, onGround: true, airSupply: 200 },
    targetPos: { x: 1, y: 60, z: 0 },
    toolContext: { items: [ironPick], held: ironPick, effects: {}, helmetEffects: helmetAqua },
  });
  assert.equal(unloadedAdmit.ok, false, `admitDig with unloaded eye cell must fail closed, got ${JSON.stringify(unloadedAdmit)}`);

  const stack = new AutonomyStack();
  stack.recordReflexOutcome({
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    hazard: 'drowning',
    epoch: stack.epoch,
    stopGeneration: stack.stopGeneration,
    regionKey: '0,3,0',
    exitKey: '0,62,0',
    now: 5000,
    result: { vitalOutcome: 'no_op', breathable: true, airSupply: null, oxygenLevel: null, inWater: true },
  });
  assert.equal(stack._backoffs._breathRefuge, null, 'no_op with null airSupply/oxygenLevel while inWater must NOT set _breathRefuge cooldown');
});

test('W2-3: cavern ceiling stall with forcedMoves=0 triggers monotonic progress reroute to adjacent air, and stale-epoch rescue returns notSent', async () => {
  let navInvoked = false;
  const staleDriver = {
    epoch: 5,
    stopGeneration: 0,
    profile: { name: 'local' },
    ledger: { item: () => null },
    session: { ended: false, gate: { done: true }, bot: { entity: { position: { x: 0, y: 24, z: 0 } }, game: { dimension: 'overworld' } } },
    terrain: () => makeTerrainFromMap(new Map()).terrain,
    operation: async (_ctx, fn) => fn({ bot: {}, signal: new AbortController().signal, guard: () => {}, epoch: 5 }),
    runNavigation: async () => { navInvoked = true; return { reached: true }; },
    emit: () => {},
  };
  await assert.rejects(
    () => executeMove(staleDriver, { to: { x: 0, y: 25, z: 0 }, route: 'safe', maxBreak: 0, maxPlace: 0 }, { epoch: 4, isReflex: true, reflexHazard: 'drowning' }),
    (err) => err?.code === E.EPOCH_STALE && err?.details?.dispatch === 'notSent',
    'stale-epoch vital rescue must be rejected as EPOCH_STALE with dispatch=notSent before running',
  );
  assert.equal(navInvoked, false, 'stale-epoch rescue must never invoke runNavigation');

  const cavCells = new Map();
  for (let x = -2; x <= 3; x++) {
    for (let z = -2; z <= 2; z++) {
      for (let y = 22; y <= 27; y++) {
        if (y <= 22) cavCells.set(`${x},${y},${z}`, 'stone');
        else if (y <= 24) cavCells.set(`${x},${y},${z}`, 'water');
        else if ((y === 25 || y === 26) && x === 1 && z === 0) cavCells.set(`${x},${y},${z}`, 'air');
        else cavCells.set(`${x},${y},${z}`, 'stone');
      }
    }
  }
  const { terrain } = makeTerrainFromMap(cavCells);
  const bot = {
    entity: { position: { x: 0.5, y: 23.0, z: 0.5 }, velocity: { x: 0, y: 0, z: 0 }, onGround: false, isInWater: true, width: 0.6, height: 1.8, eyeHeight: 1.62 },
    game: { dimension: 'overworld' },
    health: 20,
    oxygenLevel: 4,
    airSupply: 60,
    entities: {},
    setControlState: () => {},
    clearControlStates: () => {},
    lookAt: async () => {},
    on: () => {},
    off: () => {},
  };
  let traveledX1 = false;
  let ticks = 0;
  const driver = {
    epoch: 1,
    stopGeneration: 0,
    profile: { name: 'local' },
    session: { ended: false, gate: { done: true }, bot, airSupply: 60, ownOxygenLevel: 4 },
    ownAirSupply: () => bot.airSupply,
    ownOxygenLevel: () => bot.oxygenLevel,
    stopLatch: { halted: false },
    data: mcData,
    emit: () => {},
    sleep: async () => {
      ticks++;
      if (traveledX1) {
        bot.entity.position = { x: 1.5, y: 24.0, z: 0.5 };
        bot.airSupply = 240;
        bot.oxygenLevel = 16;
      }
    },
  };
  const initialBlockedPlan = {
    pos: { x: 0, y: 25, z: 0 },
    exitKey: '0,25,0',
    regionKey: '0,1,0',
    stateSig: 's1',
    category: 'water_air_pocket',
    route: [{ x: 0, y: 24, z: 0, motion: 'swim_up' }],
  };
  const origLookAt = bot.lookAt;
  bot.lookAt = async (pt) => {
    if (pt && pt.x > 1.0) traveledX1 = true;
    return origLookAt();
  };
  const host = {
    terrain,
    bot,
    body: driver,
    now: () => performance.now(),
    sleep: driver.sleep,
    controls: { control: () => {}, clear: () => {} },
  };
  const res = await runSelectedVitalExit(
    driver,
    host,
    { vitalPlan: initialBlockedPlan, escape: 'drowning' },
    { route: 'safe', maxBreak: 0, maxPlace: 0 },
    { bot, epoch: 1, signal: new AbortController().signal, guard: () => {}, stopGeneration: 0, timeoutMs: 2500 },
  );
  assert.equal(traveledX1, true, `ceiling stall with forcedMoves=0 must trigger monotonic-progress reroute toward x=1 air pocket (ticks=${ticks}, res=${JSON.stringify(res)})`);
});
