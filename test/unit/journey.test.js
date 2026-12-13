import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import minecraftData from 'minecraft-data';
import { MineflayerAdapter } from '#dist/body/mineflayer-adapter.js';
import { driverOperation } from '#dist/body/driver/driver-actions.js';
import { runDriverNavigation } from '#dist/body/driver/driver-nav-host.js';
import { executeMove } from '#dist/body/v5/move-executor.js';
import { JourneyOrchestrator, TerrainView } from '#dist/body/navigation/index.js';
import { ActionArbiter } from '#dist/daemon/action-arbiter.js';
import { JobQueueManager } from '#dist/daemon/job-queue-manager.js';

const data = minecraftData('1.20.1');
const start = { x: 0.5, y: 32, z: 0.5 };
const far = { x: 100, y: 32, z: 0 };

// A dry, open column below sea level. Only the world and bot I/O are simulated.
function journeyRig({ yieldAtStart = false } = {}) {
  const legs = [];
  const blockAt = p => {
    const solid = p.y < start.y;
    const name = solid ? 'stone' : 'air';
    return {
      name, position: { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) },
      stateId: data.blocksByName[name].defaultState, diggable: solid,
      boundingBox: solid ? 'block' : 'empty', shapes: solid ? [[0, 0, 0, 1, 1, 1]] : [], properties: {},
    };
  };
  const bot = Object.assign(new EventEmitter(), {
    entity: { position: { ...start }, velocity: { x: 0, y: 0, z: 0 }, onGround: true, width: 0.6, height: 1.8, eyeHeight: 1.62 },
    game: { dimension: 'overworld' }, health: 20, entities: {},
    clearControlStates() {}, setControlState() {}, async look() {},
  });
  const driver = Object.assign(new EventEmitter(), {
    epoch: 1, dimension: () => 'overworld', blockAt, observedBlock: blockAt,
    isFullBlock: name => name === 'stone', toolSnapshot: () => ({ usableTools: [] }),
    authoritativeCount: () => 0, verifier: { isWriteLocked: () => false, isUncertain: () => false },
    bot, session: { bot, writeGeneration: 0, tactical: {} },
    controls: new AbortController(), ledger: { item: () => null },
    _cancelSmoothGaze() {}, track: p => p, _navigationTimingCtx: () => ({}),
    terrain: () => terrain, _navigationHost: () => host,
    operation: (...args) => driverOperation(driver, ...args),
    v5Move: (...args) => executeMove(driver, ...args),
    runNavigation(goal, spec, op) {
      legs.push(goal.kind);
      if (yieldAtStart && legs.length === 1) queue.requestOwnerSoftYield(job, { seq: 42 });
      return runDriverNavigation(driver, goal, spec, op);
    },
  });
  const terrain = new TerrainView(driver);
  const host = { ...driver, body: driver, bot, terrain, now: () => performance.now(),
    controls: { control() {}, clear() {} }, worldQuery: { sectionRev: 1 }, data };
  const adapter = new MineflayerAdapter();
  adapter.epoch = 1;
  adapter.driver = driver;
  const arbiter = new ActionArbiter(adapter);
  const lease = arbiter.acquire('journey', 1);
  const job = { lease };
  const queue = new JobQueueManager({ active: job }, { arbiter });
  const move = args => arbiter.execute(lease, true, ctx => adapter.execute(
    'mc.move', { route: 'safe', timeoutMs: 1000, ...args }, ctx));
  return { move, legs, lease };
}

test('owner yield during a long move stops after the current leg without hard cancellation', async () => {
  const { move, legs, lease } = journeyRig({ yieldAtStart: true });
  const result = await move({ to: far });
  assert.deepEqual([lease.signal.aborted, lease.softYieldSignal.aborted], [false, true]);
  assert.deepEqual([result.reason, result.dispatch, result.effects], ['interrupted', 'notSent', 'confirmed']);
  assert.equal(legs.length, 1);
});

test('a journey retries only an explicit reflex pause with no pending write', async () => {
  for (const [first, expected] of [
    [{ reason: 'paused_by_reflex' }, 2],
    [{ reason: 'interrupted' }, 1],
    [{ reason: 'paused_by_reflex', pendingWrite: { id: 1 }, effects: 'unknown' }, 1],
    [{ reason: 'paused_by_reflex', dispatch: 'inDoubt' }, 1],
  ]) {
    let calls = 0;
    const trip = new JourneyOrchestrator({
      getPos: () => start,
      runLeg: async () => ++calls === 1 ? first : { reached: true },
    });
    const result = await trip.execute({ to: start });
    assert.equal(calls, expected, first.reason);
    if (first.pendingWrite || first.dispatch === 'inDoubt') assert.equal(result.effects, 'unknown');
  }
});

test('owner yield at a relay keeps prior edits and skips the next leg', async () => {
  const softYield = new AbortController();
  let calls = 0;
  const trip = new JourneyOrchestrator({
    getPos: () => start,
    runLeg: async () => {
      calls++;
      softYield.abort();
      return { reached: true, edits: { placed: 1 } };
    },
  });
  const result = await trip.execute({ to: far }, { softYieldSignal: softYield.signal });
  assert.deepEqual([calls, result.reason, result.effects, result.edits.placed], [1, 'interrupted', 'partial', 1]);
});

test('open ground below sea level satisfies surface unless the caller sets a higher minimum', async () => {
  const { move, legs } = journeyRig();
  for (const surface of [true, {}, { minY: start.y }]) {
    const result = await move({ surface });
    assert.equal(result.reached, true, JSON.stringify(surface));
    assert.equal(result.timing.expanded, 0);
    assert.deepEqual(result.edits, { broken: 0, placed: 0, opened: 0 });
  }
  assert.deepEqual(legs, ['surface', 'surface', 'surface']);
  const relays = [];
  const trip = new JourneyOrchestrator({
    getPos: () => start,
    runLeg: async args => { relays.push(args); return { reached: false, reason: 'no_path' }; },
  });
  await trip.execute({ surface: { minY: 64 }, route: 'safe' });
  assert.ok(relays[0].level.y > start.y && relays[0].level.y <= 64);
  assert.deepEqual([relays[0].maxBreak, relays[0].maxPlace], [0, 0]);
});
