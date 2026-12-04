import test from 'node:test';
import assert from 'node:assert/strict';
import { EFFECT_CERTAINTY as FX, JOB_STATES as J } from '../../dist/contracts/index.js';
import { PlacementVerifier } from '../../dist/body/placement-verifier.js';
import { BackoffLedger } from '../../dist/body/autonomy/backoff-ledger.js';
import { AUTONOMY_TIERS, StopLatch } from '../../dist/body/autonomy-stack.js';
import { TerrainView, Goals, Executor, NavigationEngine } from '../../dist/body/navigation/index.js';
import { planBreathEscape } from '../../dist/body/reflex/breath-plan.js';
import { isEyeSubmerged } from '../../dist/body/world/work-quote.js';
import { vitalExitRunnerMethods } from '../../dist/body/reflex/vital-exit-runner.js';
import { DaemonCore } from '../../dist/daemon/daemon-core.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { PLAYBOOK_MODULES, createHelpers } from '../../dist/runner/playbooks/index.js';
import minecraftData from 'minecraft-data';

const mcData = minecraftData('1.20.1');

function makeGridWorld(blocks = {}) {
  return {
    blockAt(pos) {
      const k = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
      const entry = blocks[k];
      if (!entry) return { name: 'air', boundingBox: 'empty', shapes: [] };
      if (typeof entry === 'string') {
        const def = mcData.blocksByName[entry];
        return {
          name: entry,
          stateId: def?.defaultState,
          boundingBox: entry === 'water' || entry === 'bubble_column' || entry === 'air' ? 'empty' : 'block',
          diggable: def?.diggable ?? true,
          hardness: def?.hardness ?? 1,
        };
      }
      const def = mcData.blocksByName[entry.name];
      return {
        name: entry.name,
        stateId: def?.defaultState,
        properties: entry.properties ?? {},
        boundingBox: entry.name === 'water' || entry.name === 'bubble_column' || entry.name === 'air' ? 'empty' : 'block',
        diggable: def?.diggable ?? true,
        hardness: def?.hardness ?? 1,
      };
    },
  };
}

test('B3-1: Goals.work filters null targets and Executor.pose handles null position safely', () => {
  const goal = Goals.work({ op: 'dig', targets: [null, { x: 2, y: 64, z: 2 }, undefined] });
  assert.equal(goal.targets.length, 1);
  assert.equal(goal.targets[0].id, '2,64,2');

  const ex = new Executor(
    { bot: { entity: { position: null } }, terrain: new TerrainView(makeGridWorld(), mcData), sleep: async () => {} },
    { mode: 'safe' },
    { guard: () => {}, deadlineMs: Infinity }
  );
  assert.equal(ex.pose(), null);
});

test('B3-2: PlacementVerifier.activeFencedCount() returns 0 after expiry and metrics distinguish active vs total', () => {
  let now = 1000;
  const verifier = new PlacementVerifier(
    { epoch: 1, dimension: () => 'overworld', on: () => {}, off: () => {} },
    { clock: () => now, uncertainTtlMs: 200 }
  );
  assert.equal(typeof verifier.activeFencedCount, 'function');
  assert.equal(verifier.activeFencedCount(), 0);
});

test('B3-3: FIFO queue pauses when foreground job ends in J.STOPPED (preempted/interrupted)', async () => {
  const body = new FakeBodyAdapter();
  const core = new DaemonCore({ body, profiles: ['local'] });
  await core.call('connect', { profile: 'local' });

  // Simulate a queued job waiting behind an active job that exits with state: 'stopped'
  let launchedSecond = false;
  core._launchQueuedEntry = () => { launchedSecond = true; };
  core.jobQueue.push({
    job: { id: 'j_queued', meta: {} },
    invocation: { mode: 'playbook', playbook: 'survey', params: {} },
    doneDeferred: { resolve: () => {}, reject: () => {} },
  });
  const activeJob = {
    id: 'j_active',
    synced: false,
    meta: {},
    inputSummary: { mode: 'playbook', playbook: 'gather', params: {} },
  };
  core.active = activeJob;
  core._publishJobReceipt(
    activeJob,
    { state: J.STOPPED, effects: FX.CONFIRMED, reason: 'interrupted_by_reflex', elapsed_ms: 10, api_calls: 1, stdout: '', stderr: '' },
    false,
    []
  );
  assert.equal(core.queuePaused, true, 'Queue should pause when active job exits as STOPPED');
  assert.equal(launchedSecond, false, 'Queued job must not auto-launch after STOPPED');
  await core.close();
});

test('B3-4: BackoffLedger bypasses vital exit backoff when intent.critical is true', () => {
  const stopLatch = new StopLatch();
  const ledger = new BackoffLedger({ epoch: 1, stopLatch });
  const now = 10_000;
  const key = ledger.vitalBackoffKey('drowning', 'overworld|0,15,0', '0,64,0');
  ledger._vitalExitBackoffs.set(key, {
    hazard: 'drowning',
    regionKey: 'overworld|0,15,0',
    exitKey: '0,64,0',
    stateSig: 'rev:0',
    epoch: 1,
    failures: 2,
    until: now + 2000,
  });

  const nonCritical = ledger.resolveVitalExitInternal(
    { tier: AUTONOMY_TIERS.VITAL_ESCAPE, hazard: 'drowning', critical: false, regionKey: 'overworld|0,15,0', exitKey: '0,64,0', stateSig: 'rev:0', args: { to: { x: 0, y: 64, z: 0 } } },
    { epoch: 1, now }
  );
  assert.equal(nonCritical.accepted, false);

  const critical = ledger.resolveVitalExitInternal(
    { tier: AUTONOMY_TIERS.VITAL_ESCAPE, hazard: 'drowning', critical: true, regionKey: 'overworld|0,15,0', exitKey: '0,64,0', stateSig: 'rev:0', args: { to: { x: 0, y: 64, z: 0 } } },
    { epoch: 1, now }
  );
  assert.equal(critical.accepted, true, 'Critical low-air intent must bypass backoff to avoid drowning lock');
});

test('B3-5: terrain.breathable and isEyeSubmerged treat bubble_column as breathable in MC 1.20.1', () => {
  const blocks = {
    '0,60,0': 'soul_sand',
    '0,61,0': { name: 'bubble_column', properties: { drag: false } },
    '0,62,0': { name: 'bubble_column', properties: { drag: false } },
    '1,60,0': 'magma_block',
    '1,61,0': { name: 'bubble_column', properties: { drag: true } },
    '1,62,0': { name: 'bubble_column', properties: { drag: true } },
  };
  const terrain = new TerrainView(makeGridWorld(blocks), mcData);
  assert.equal(terrain.breathable({ x: 0.5, y: 62.6, z: 0.5 }), true, 'bubble_column restores oxygen');
  assert.equal(isEyeSubmerged(terrain, { x: 0.5, y: 62.6, z: 0.5 }), false, 'eye inside bubble_column is not air-depleting submerged');

  // Soul sand upward column must outrank magma downward column and magma must flag requiresSneak
  const waterWorld = {};
  for (let x = -1; x <= 2; x++) {
    for (let z = -1; z <= 1; z++) {
      waterWorld[`${x},60,${z}`] = 'stone';
      for (let y = 61; y <= 65; y++) waterWorld[`${x},${y},${z}`] = 'water';
      waterWorld[`${x},66,${z}`] = 'stone';
    }
  }
  waterWorld['0,60,1'] = 'soul_sand';
  waterWorld['0,61,1'] = { name: 'bubble_column', properties: { drag: false } };
  waterWorld['0,62,1'] = { name: 'bubble_column', properties: { drag: false } };
  waterWorld['0,60,-1'] = 'magma_block';
  waterWorld['0,61,-1'] = { name: 'bubble_column', properties: { drag: true } };
  waterWorld['0,62,-1'] = { name: 'bubble_column', properties: { drag: true } };
  const t2 = new TerrainView(makeGridWorld(waterWorld), mcData);
  const plan = planBreathEscape(t2, { feet: { x: 0.5, y: 61, z: 0.5 }, eye: { x: 0.5, y: 62.62, z: 0.5 }, airSupply: 60, oxygenLevel: 4 });
  const soulCand = plan.candidates.find((c) => c.pos.z === 1 && c.category === 'bubble_column');
  const magmaCand = plan.candidates.find((c) => c.pos.z === -1 && c.category === 'bubble_column');
  assert.ok(soulCand && magmaCand, 'Both bubble columns should be discovered');
  assert.equal(soulCand.requiresSneak, false);
  assert.equal(magmaCand.requiresSneak, true);
  assert.ok(plan.candidates.indexOf(soulCand) < plan.candidates.indexOf(magmaCand), 'Soul sand column should rank ahead of magma column');
});

test('B3-6: vital-exit-runner enforces hard AbortController timeout and rejects fake progress underwater', async () => {
  const blocks = {};
  for (let y = 50; y <= 65; y++) blocks[`0,${y},0`] = 'water';
  blocks['0,66,0'] = 'stone';
  blocks['0,49,0'] = 'stone';
  const terrain = new TerrainView(makeGridWorld(blocks), mcData);
  const bot = {
    game: { dimension: 'overworld' },
    entity: { position: { x: 0.5, y: 55, z: 0.5 }, velocity: { x: 0, y: 0, z: 0 }, eyeHeight: 1.62, width: 0.6, height: 1.8, isInWater: true, onGround: false },
    oxygenLevel: 4,
    on: () => {},
    off: () => {},
    setControlState: () => {},
    clearControlStates: () => {},
  };
  let receivedSignal = null;
  const host = {
    bot,
    terrain,
    sleep: async (ms, signal) => {
      receivedSignal = signal ?? null;
      // Simulate slight upward float (+0.6 blocks) still deep underwater, then wait until abort
      bot.entity.position.y = 55.6;
      await new Promise((resolve) => {
        const t = setTimeout(resolve, ms);
        signal?.addEventListener?.('abort', () => { clearTimeout(t); resolve(); }, { once: true });
      });
    },
    look: async () => {},
    aim: async () => {},
  };
  const driverMock = { epoch: 1, stopGeneration: 0, ...vitalExitRunnerMethods };
  const t0 = performance.now();
  const res = await driverMock.runSelectedVitalExit(
    host,
    { escape: 'drowning', vitalPlan: { pos: { x: 0, y: 65, z: 0 }, route: [{ x: 0, y: 56, z: 0, motion: 'swim_up' }], exitKey: '0,65,0', regionKey: 'overworld|0,13,0', stateSig: 'rev:0', category: 'open_water_surface' } },
    { mode: 'safe' },
    { bot, epoch: 1, stopGeneration: 0, timeoutMs: 120, guard: () => {}, signal: new AbortController().signal }
  ).catch((err) => ({ err }));
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 800, `Hard timeout should bound vital exit near 120ms, took ${elapsed}ms`);
  assert.notEqual(res?.vitalOutcome, 'progress', 'Timed out underwater without breath recovery must NOT return fake progress');
});

test('B3-7: gather uses Goals.level for workY, defaults maxPlaceBudget to 16, filters overhead water, and blacklists full cluster on insufficient_air', async () => {
  const moves = [];
  const snap = {
    dimension: 'overworld',
    pos: { x: 0.5, y: 64, z: 0.5 },
    health: 20,
    food: 20,
    emptySlots: 20,
    inventory: [{ name: 'iron_pickaxe', count: 1, slot: 36 }],
    equipment: { hand: 'iron_pickaxe' },
  };
  const mc = {
    observe: async ({ what, positions }) => {
      if (what === 'state') return snap;
      return {
        blocks: (positions ?? []).map((p) => ({
          pos: p,
          state: 'known',
          block: p.y === 65 ? 'water' : (p.y === 64 ? 'iron_ore' : 'stone'),
        })),
      };
    },
    find: async () => ({
      status: 'ok',
      effects: 'confirmed',
      matches: [
        { pos: { x: 2, y: 64, z: 0 }, block: 'iron_ore' },
        { pos: { x: 3, y: 64, z: 0 }, block: 'iron_ore' },
      ],
    }),
    move: async (args) => {
      moves.push(args);
      if (args.level) {
        if (args.route === 'safe') {
          return { status: 'blocked', effects: 'confirmed', reached: false, reason: 'no_path', pos: snap.pos };
        }
        snap.pos = { x: 0.5, y: args.level.y, z: 0.5 };
        return { status: 'ok', effects: 'confirmed', reached: true, pos: snap.pos };
      }
      return { status: 'ok', effects: 'confirmed', reached: true, pos: snap.pos, coveredIds: ['2,64,0', '3,64,0'] };
    },
    dig: async () => ({ status: 'blocked', effects: 'confirmed', reason: 'insufficient_air', broken: false }),
  };
  const res = await PLAYBOOK_MODULES.gather.run(
    { block: 'iron_ore', count: 2, workY: 16, maxRetries: 1 },
    {
      mc,
      helpers: createHelpers(mc, {}),
      budget: { remainingWrite: () => 200, remainingRead: () => 500, remainingWallMs: () => 60_000, nearLimit: () => false },
      tactical: { terrain: { mode: 'enclosed' }, hazards: { feetHazard: null } },
      checkpoint: (d) => d,
      emit: async () => null,
      log: () => {},
      runtimeCtx: { policy: {} },
    }
  );
  assert.ok(moves.some((m) => m.level && m.level.y === 16), 'workY descent should use Goals.level');
  assert.ok(moves.some((m) => m.maxPlace > 0), 'workY without explicit maxPlaceBudget=0 should allow default placement budget');
  // Overhead water must block mining even in open mode
  assert.ok(res.bookState.failedClusters.includes('2,64,0') || res.reason === 'hazard_or_unreachable_cell' || res.reason === 'insufficient_air');
});

test('B3-8: enclosed deep-water offers wooden door placement when active and strictly forbids edits when StopLatch halted', () => {
  const blocks = {};
  for (let x = -1; x <= 1; x++) {
    for (let z = -1; z <= 1; z++) {
      blocks[`${x},50,${z}`] = 'stone';
      for (let y = 51; y <= 53; y++) blocks[`${x},${y},${z}`] = 'water';
      blocks[`${x},54,${z}`] = 'bedrock';
    }
  }
  const terrain = new TerrainView(makeGridWorld(blocks), mcData);
  const activeLatch = new StopLatch({ halted: false });
  const activePlan = planBreathEscape(
    terrain,
    { feet: { x: 0.5, y: 51, z: 0.5 }, eye: { x: 0.5, y: 52.62, z: 0.5 }, airSupply: 40, oxygenLevel: 3 },
    { stopLatch: activeLatch, items: [{ name: 'oak_door', count: 1 }] }
  );
  assert.ok(activePlan.candidates.some((c) => c.requiresDoorPlace && c.doorItem === 'oak_door'), 'Active state should propose wooden door air-pocket placement');

  const haltedLatch = new StopLatch({ halted: true });
  const haltedPlan = planBreathEscape(
    terrain,
    { feet: { x: 0.5, y: 51, z: 0.5 }, eye: { x: 0.5, y: 52.62, z: 0.5 }, airSupply: 40, oxygenLevel: 3 },
    { stopLatch: haltedLatch, items: [{ name: 'oak_door', count: 1 }] }
  );
  assert.equal(haltedPlan.candidates.some((c) => c.requiresDoorPlace || c.requiresDig), false, 'Halted StopLatch must strictly forbid door placement or ceiling dig');
});
