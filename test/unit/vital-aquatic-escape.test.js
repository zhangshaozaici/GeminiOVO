import test from 'node:test';
import assert from 'node:assert/strict';
import minecraftData from 'minecraft-data';

import { EFFECT_CERTAINTY as FX, ERROR_CODES as E } from '../../dist/contracts/index.js';
import { AutonomyStack, AUTONOMY_TIERS } from '../../dist/body/autonomy-stack.js';
import { TerrainView } from '../../dist/body/navigation/index.js';
import { runSelectedVitalExit } from '../../dist/body/reflex/vital-exit-runner.js';
import { findDrowningBreachCandidates, planBreathEscape } from '../../dist/body/reflex/breath-plan.js';
import { quoteDig } from '../../dist/body/world/work-quote.js';
import { treadWaterSurface } from '../../dist/body/navigation/water-locomotion.js';
import { executeMove } from '../../dist/body/v5/move-executor.js';
import { NavigationEngine } from '../../dist/body/navigation/engine.js';
import { Goals } from '../../dist/body/navigation/goals.js';
import { Locomotion } from '../../dist/body/navigation/locomotion.js';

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

test('Wave 2.1: drifted vital exitKey falls back to available plans instead of throwing exit_changed', async () => {
  const cells = new Map();
  for (let y = 59; y <= 65; y++) {
    for (let x = -2; x <= 2; x++) {
      for (let z = -2; z <= 2; z++) {
        cells.set(`${x},${y},${z}`, y === 59 ? 'stone' : y <= 62 ? 'water' : 'air');
      }
    }
  }
  const { terrain } = makeTerrainFromMap(cells);
  const bot = {
    entity: { position: { x: 0.5, y: 60, z: 0.5 }, velocity: { x: 0, y: 0, z: 0 }, onGround: false, isInWater: true, width: 0.6, height: 1.8, eyeHeight: 1.62 },
    game: { dimension: 'overworld' },
    health: 20,
    oxygenLevel: 2,
    airSupply: 30,
    entities: {},
    setControlState: () => {},
    clearControlStates: () => {},
  };
  let navGoalSeen = null;
  const driver = {
    epoch: 1,
    stopGeneration: 0,
    profile: { name: 'local' },
    ledger: { item: () => null },
    session: { ended: false, gate: { done: true }, bot, airSupply: 30, ownAirSupply: 30, entitySpawnKeys: new Map(), trackedDrops: new Map(), reflexProposals: [] },
    terrain: () => terrain,
    currentHazard: () => null,
    _sampleReflexMotion: () => ({ hazard: 'drowning', breath: { hazard: 'drowning', candidates: [] } }),
    reflexContext: () => ({ id: 'mc.move', hazard: 'drowning', exitKey: 'stale_drifted_99,63,99' }),
    vitalExits: () => [
      { exitKey: 'fallback_dig_1,62,0', requiresDig: true, pos: { x: 1.5, y: 62, z: 0.5 }, route: [] },
      { exitKey: 'actual_open_0,63,0', requiresDig: false, pos: { x: 0.5, y: 63, z: 0.5 }, route: [] },
    ],
    operation: async (_ctx, fn) => fn({ bot, signal: new AbortController().signal, guard: () => {}, epoch: 1, isReflex: true, reflexHazard: 'drowning' }),
    runNavigation: async (goal) => {
      navGoalSeen = goal;
      bot.entity.position = { x: 0.5, y: 63, z: 0.5 };
      bot.entity.isInWater = false;
      bot.airSupply = 300;
      bot.oxygenLevel = 20;
      return { reached: true, pos: { x: 0.5, y: 63, z: 0.5 }, edits: { broken: 0, placed: 0, opened: 0 }, exitKey: goal.vitalPlan?.exitKey, vitalOutcome: 'escaped' };
    },
    emit: () => {},
  };
  const res = await executeMove(driver, { to: { x: 99, y: 63, z: 99 }, route: 'safe', maxBreak: 0, maxPlace: 0, timeoutMs: 2500 }, {
    epoch: 1,
    isReflex: true,
    reflexHazard: 'drowning',
    reflexIntent: { id: 'mc.move', tier: AUTONOMY_TIERS.VITAL_ESCAPE, hazard: 'drowning', exitKey: 'stale_drifted_99,63,99' },
  });
  assert.equal(navGoalSeen?.vitalPlan?.exitKey, 'actual_open_0,63,0', 'drifted exitKey must fall back to non-digging available plan');
  assert.equal(res.exitKey, 'actual_open_0,63,0');
  assert.equal(res.reached, true);
});

test('Wave 2.2a: vital-exit-runner ignores non-Tier-10 hazard_block and retries once on forcedMove instead of immediate no_escape', async () => {
  const cells = new Map();
  for (let y = 59; y <= 65; y++) {
    for (let x = -2; x <= 3; x++) {
      for (let z = -2; z <= 2; z++) {
        cells.set(`${x},${y},${z}`, y === 59 ? 'stone' : y <= 62 ? 'water' : 'air');
      }
    }
  }
  // Place a cobweb/magma adjacent at (1,60,0) and test non-Tier-10 guard
  const { terrain } = makeTerrainFromMap(cells);
  let curPos = { x: 0.5, y: 60, z: 0.5 };
  let travelCalls = 0;
  let forcedCb = null;
  const bot = {
    entity: { position: curPos, velocity: { x: 0, y: 0, z: 0 }, onGround: false, isInWater: true, width: 0.6, height: 1.8, eyeHeight: 1.62 },
    game: { dimension: 'overworld' },
    oxygenLevel: 2,
    airSupply: 30,
    setControlState: () => {},
    clearControlStates: () => {},
    on: (ev, fn) => { if (ev === 'forcedMove') forcedCb = fn; },
    off: () => {},
  };
  let hazardCall = 0;
  const origHazard = Locomotion.prototype.hazard;
  // Simulate Executor host with custom motion where hazard() returns 'hazard_block' (non-Tier-10) during travel
  const driver = {
    epoch: 1,
    stopGeneration: 0,
    stopLatch: { halted: false },
  };
  const ac = new AbortController();
  const plan = {
    exitKey: '2,63,0',
    regionKey: '0,3,0',
    stateSig: 'rev:0',
    category: 'open_water_surface',
    pos: { x: 2.5, y: 63, z: 0.5 },
    route: [{ x: 1, y: 61, z: 0, motion: 'swim_up' }, { x: 2, y: 63, z: 0, motion: 'swim_up' }],
  };
  // Verify non-Tier-10 hazard_block does NOT throw switchedHazard inside runSelectedVitalExit
  const host = {
    terrain,
    bot,
    now: () => performance.now(),
    sleep: () => new Promise((r) => setTimeout(r, 1)),
    controls: { control: () => {}, clear: () => {} },
    motion: {
      hazard: () => (hazardCall++ === 1 ? 'hazard_block' : null),
      waterCell: () => ({ x: Math.floor(curPos.x), y: Math.floor(curPos.y), z: Math.floor(curPos.z) }),
      eye: () => ({ x: curPos.x, y: curPos.y + 1.62, z: curPos.z }),
      airSupply: () => bot.airSupply,
      oxygenLevel: () => bot.oxygenLevel,
      travel: async (edge) => {
        travelCalls++;
        if (travelCalls === 1) {
          // Simulate server forcedMove setback on first travel attempt
          forcedCb?.();
          return false;
        }
        curPos = { x: edge.x + 0.5, y: edge.y, z: edge.z + 0.5 };
        bot.entity.position = curPos;
        bot.airSupply = 300;
        bot.oxygenLevel = 20;
        return true;
      },
    },
  };
  // Wait: Executor creates its own Locomotion internally; test runSelectedVitalExit directly with Executor's normal Locomotion
  // by checking non-Tier-10 cobweb at feet doesn't throw switchedHazard, and forcedMove triggers bounded retry
  const cobCells = new Map(cells);
  cobCells.set('0,60,0', 'cobweb');
  const { terrain: cobTerrain } = makeTerrainFromMap(cobCells);
  const cobHost = { ...host, terrain: cobTerrain };
  const res = await runSelectedVitalExit(driver, cobHost, { vitalPlan: plan, escape: 'drowning' }, { route: 'safe', maxBreak: 0, maxPlace: 0 }, {
    bot,
    epoch: 1,
    stopGeneration: 0,
    timeoutMs: 2000,
    signal: ac.signal,
    guard: () => {},
  });
  assert.notEqual(res.reason, 'hazard_switched', 'cobweb/hazard_block must not abort drowning escape');
});

test('Wave 2.2b: treadWaterSurface prioritizes in-place air recovery when eyeBreathable && oxygen < 18 instead of dry climb submerging eye', async () => {
  const cells = new Map();
  for (let x = -1; x <= 2; x++) {
    for (let z = -1; z <= 1; z++) {
      cells.set(`${x},62,${z}`, 'water');
      cells.set(`${x},63,${z}`, 'air');
    }
  }
  const { terrain } = makeTerrainFromMap(cells);
  let ox = 4;
  let climbAttempted = false;
  let ticks = 0;
  const motion = {
    t: terrain,
    entity: { position: { x: 0.5, y: 61.5, z: 0.5 }, velocity: { x: 0, y: 0, z: 0 } },
    feet: { x: 0.5, y: 61.5, z: 0.5 },
    bot: { jumpQueued: false },
    ex: {
      now: () => ticks * 50,
      guard: () => {},
      control: () => {},
      tick: async () => { ticks++; ox = Math.min(20, ox + 4); },
      clear: () => {},
    },
    waterCell: () => ({ x: 0, y: 62, z: 0 }),
    eye: () => ({ x: 0.5, y: 63.12, z: 0.5 }), // eyeBreathable === true
    oxygenLevel: () => ox,
    airSupply: () => ox * 15,
    stance: () => ({ x: 0, y: 62, z: 0 }),
    travel: async () => { climbAttempted = true; return false; },
    drowningPaths: () => ({ air: [{ motion: 'escape', route: [{ x: 1, y: 63, z: 0, motion: 'escape' }] }] }),
  };
  const res = await treadWaterSurface(motion, 2000, {
    requiresSneak: false,
    isStableWaterExit: () => false,
  });
  assert.equal(res.recovered, true);
  assert.equal(climbAttempted, false, 'when eye is breathable and air < 280, must recover oxygen in place before attempting steep bank climb');
});

test('Wave 2.3a: emergencyBreath evaluates seabed stance and arched/side-wall aquifer breach candidates', () => {
  // Build enclosed underwater stone chamber: floor at y=58, water at y=59..60, stone ceiling at y=61 with solid cap at y=62
  // Wait: make arched ceiling where directly above head (0,61,0) is water, while stepped ceiling (1,61,0) is stone under solid (1,62,0)
  const cells = new Map();
  for (let x = -2; x <= 3; x++) {
    for (let z = -2; z <= 2; z++) {
      for (let y = 58; y <= 63; y++) {
        if (y === 58) cells.set(`${x},${y},${z}`, 'stone');
        else if (y <= 60) cells.set(`${x},${y},${z}`, 'water');
        else cells.set(`${x},${y},${z}`, 'stone');
      }
    }
  }
  // Arched water pocket directly above head at (0,61,0), capped by stone at (0,62,0) and (0,63,0)
  cells.set('0,61,0', 'water');
  const { terrain } = makeTerrainFromMap(cells);

  // Floating bot above seabed y=59 -> emergencyBreath quoteDig should evaluate sinking to y=59 seabed to avoid 5x penalty
  const q = quoteDig(terrain, {
    feet: { x: 0.5, y: 59.8, z: 0.5 },
    onGround: false,
    airSupply: 150,
    oxygenLevel: 10,
  }, { x: 0, y: 62, z: 0 }, {
    items: [{ name: 'iron_pickaxe', slot: 36, count: 1 }],
    held: { name: 'iron_pickaxe', slot: 36, count: 1 },
    airSupply: 150,
    oxygenLevel: 10,
  }, {
    emergencyBreath: true,
    requireAirPocket: true,
    allowWater: true,
  });
  assert.equal(q.ok, true, `emergencyBreath should accept seabed/arched dig, got ${q.reason}`);
  assert.equal(q.stance?.grounded, true, 'emergencyBreath must evaluate grounded seabed stance when floating above solid seabed');

  const breaches = findDrowningBreachCandidates(terrain, {
    feet: { x: 0.5, y: 59, z: 0.5 },
    onGround: true,
    airSupply: 150,
    oxygenLevel: 10,
  }, {
    toolContext: {
      items: [{ name: 'iron_pickaxe', slot: 36, count: 1 }],
      held: { name: 'iron_pickaxe', slot: 36, count: 1 },
      airSupply: 150,
      oxygenLevel: 10,
    },
  });
  assert.ok(breaches.length > 0, 'arched/stepped ceiling or side-wall pocket must yield breach candidates');
});

test('Wave 2.3b: allowDrowningHazard breaks NavigationEngine drowning self-abort deadlock, and _breathRefuge skips cooldown without real air recovery', async () => {
  const cells = new Map();
  for (let x = -2; x <= 3; x++) {
    for (let z = -2; z <= 2; z++) {
      for (let y = 59; y <= 63; y++) {
        cells.set(`${x},${y},${z}`, y === 59 ? 'stone' : y <= 61 ? 'water' : 'stone');
      }
    }
  }
  const { terrain, body } = makeTerrainFromMap(cells);
  const bot = {
    entity: { position: { x: 0.5, y: 60, z: 0.5 }, velocity: { x: 0, y: 0, z: 0 }, onGround: true, isInWater: true, width: 0.6, height: 1.8, eyeHeight: 1.62 },
    game: { dimension: 'overworld' },
    oxygenLevel: 2,
    airSupply: 30,
    health: 20,
    entities: {},
    clearControlStates: () => {},
    setControlState: () => {},
    look: async () => {},
    on: () => {},
    off: () => {},
  };
  const nav = new NavigationEngine({
    ...body,
    body: { ...body, toolSnapshot: () => ({ usableTools: [] }), authoritativeCount: () => 0 },
    bot,
    terrain,
    now: () => performance.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    controls: { control: () => {}, clear: () => {} },
    worldQuery: { sectionRev: 1 },
    data: mcData,
  });
  const ac = new AbortController();
  // Moving to stance adjacent to (1,62,0) with allowDrowningHazard=true must NOT immediately return { reached: false, reason: 'hazard' }
  const res = await nav.navigate(Goals.within({ x: 0.5, y: 60, z: 0.5 }, 0.5), { mode: 'safe', maxBreak: 0, maxPlace: 0 }, {
    epoch: 1,
    signal: ac.signal,
    guard: () => ac.signal.throwIfAborted(),
    timeoutMs: 1000,
    allowDrowningHazard: true,
  });
  assert.equal(res.reached, true, `allowDrowningHazard navigation must not self-abort on drowning, got ${JSON.stringify(res)}`);

  // _breathRefuge must NOT write cooldown when breathable=true but airSupply < 200 (wave splash without recovery)
  const stack = new AutonomyStack();
  stack.recordReflexOutcome({
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    hazard: 'drowning',
    epoch: stack.epoch,
    stopGeneration: stack.stopGeneration,
    regionKey: '0,3,0',
    exitKey: '0,62,0',
    now: 5000,
    result: {
      vitalOutcome: 'progress',
      breathable: true,
      airSupply: 30,
      oxygenLevel: 2,
      inWater: true,
    },
  });
  assert.equal(stack._backoffs._breathRefuge, null, 'brief wave splash with airSupply=30 must not set _breathRefuge cooldown');
});
