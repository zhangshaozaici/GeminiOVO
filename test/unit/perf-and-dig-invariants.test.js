import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const mcData = require('minecraft-data')('1.20.1');

import { WindowTransport } from '#dist/body/inventory/window-transport.js';
import { Executor } from '#dist/body/navigation/executor.js';
import { preScreenWorkStances } from '#dist/body/navigation/goals.js';
import { TerrainView } from '#dist/body/navigation/terrain.js';
import { WorldGeometry } from '#dist/body/navigation/work-geometry.js';
import { quoteDig } from '#dist/body/world/work-quote.js';
import { recordReflexDamageSample } from '#dist/body/reflex/reflex-vital-plan.js';
import { WorldQuery } from '#dist/body/world-query/index.js';
import { SessionCoordinator } from '#dist/daemon/core/session-coordinator.js';
import { MetricsTracker } from '#dist/daemon/metrics-tracker.js';
import { extractCapSubAction } from '#dist/daemon/receipt-projector.js';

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

test('W1-2a: Executor.correct coalesces duplicate same-tick equivalent forcedMoves and re-triggers immediately on shifted pose', () => {
  const traces = [];
  let clearCalls = 0;
  const pos = { x: 10.5, y: 64.0, z: -3.5 };
  const bot = {
    entity: { position: pos, velocity: { x: 0, y: 0, z: 0 }, width: 0.6, height: 1.8, onGround: true },
    clearControlStates: () => { clearCalls++; },
    setControlState: () => {},
    listenerCount: () => 2,
  };
  const terrain = new TerrainView({
    rawBlock: ({ y }) => (y <= 63 ? 'stone' : 'air'),
  });
  const body = {
    epoch: 1,
    emit: (ev, payload) => { if (ev === 'trace') traces.push(payload); },
  };
  const ex = new Executor(
    { bot, terrain, body, now: () => 1000 },
    { mode: 'safe', maxBreak: 0, maxPlace: 0 },
    { epoch: 1, dimension: 'overworld', signal: new AbortController().signal, guard: () => {} },
    { broken: 0, placed: 0, opened: 0 },
  );

  // Inject 30 identical same-tick forcedMove corrections
  for (let i = 0; i < 30; i++) ex.correct({ listenerCount: 2 });
  assert.equal(ex.corrections, 1, '30 same-tick equivalent forcedMoves must only trigger 1 correction');
  assert.equal(clearCalls, 1, '30 same-tick equivalent forcedMoves must only clear controls once');
  const replanTraces = traces.filter((t) => t.event === 'nav.replan_trigger');
  assert.equal(replanTraces.length, 1, '30 same-tick equivalent forcedMoves must emit only 1 nav.replan_trigger trace');
  assert.equal(ex.coalescedForcedMoves, 29, 'must track 29 coalesced duplicate forcedMoves');

  // A shifted position in the same tick must trigger immediately
  bot.entity.position = { x: 11.2, y: 64.0, z: -3.5 };
  ex.correct({ listenerCount: 2 });
  assert.equal(ex.corrections, 2, 'shifted forcedMove pose must trigger immediate re-verification');
  assert.equal(traces.filter((t) => t.event === 'nav.replan_trigger').length, 2);
});

test('W1-2b: WorldGeometry.pose does not trust reset height=1.8 when swimming under low ceiling', () => {
  const lowWaterTerrain = new TerrainView({
    rawBlock: ({ y }) => {
      if (y <= 23) return 'stone';
      if (y === 24) return 'water';
      return 'stone';
    },
  });
  // Mineflayer physics.js resets entity.height = 1.8 on position packet even while swimming under a 1-block ceiling
  const pose = WorldGeometry.pose(
    { position: { x: 0.5, y: 24.0, z: 0.5 }, width: 0.6, height: 1.8, eyeHeight: 1.62, isInWater: true, pose: 3 },
    { terrain: lowWaterTerrain },
  );
  assert.ok(pose.height <= 0.65, `swimming pose must not trust reset height=1.8, got ${pose.height}`);
  assert.ok(pose.eyeHeight <= 0.5, `swimming pose eyeHeight must reflect low stance, got ${pose.eyeHeight}`);
});

test('W1-3: death event keeps inbound damage attribution separate from lastActionIssue and defaults to unknown', () => {
  // 1) recordReflexDamageSample must not erase recentDamageEvents ring buffer
  const session = {
    lastDamageSourceId: 42,
    lastDamageSourceAt: 1000,
    lastDamageType: 'drowning',
    lastDamageTypeAt: 1000,
    recentDamageEvents: [{ at: 1000, epoch: 1, damageType: 'drowning', sourceId: null, sourceName: null, sourceKind: null, hpDelta: null, healthAfter: 4 }],
    damageTracker: { lastHp: 6, recordSample: () => 2 },
  };
  const driver = { data: {} };
  recordReflexDamageSample(driver, session, { health: 4, entity: { position: { x: 0, y: 24, z: 0 } } }, 0, 1020);
  assert.equal(session.recentDamageEvents.length, 1, 'sampling damage must preserve recentDamageEvents history');
  assert.equal(session.recentDamageEvents[0].hpDelta, 2, 'sampling damage should enrich recentDamageEvents with hpDelta');

  // 2) SessionCoordinator must NEVER mask deathCause with lastIssueReason (paused_by_reflex) or reflexActive
  const emittedEvents = [];
  const recordedTraces = [];
  const coordinator = new SessionCoordinator({
    execState: { active: null, lastIssueReason: 'paused_by_reflex', lastIssueAt: Date.now() },
    services: {
      stopLatch: { onLifecycle: () => {}, stopGeneration: 0 },
      reflex: { active: { hazard: 'drowning', ruleId: 'vital_escape' }, setEpoch: () => {} },
      trace: { record: (r) => recordedTraces.push(r) },
      events: { append: (type, data) => emittedEvents.push({ type, data }) },
      arbiter: { lease: null, pausedLease: null },
      projectManager: { updateTurnState: () => {} },
    },
    getBody: () => ({ setEpoch: () => {}, snapshot: () => ({ pos: { x: 1, y: 24, z: 2 }, dimension: 'overworld' }) }),
    clearDiscardedDrops: () => {},
    autonomyStacks: () => [],
    clearJobQueue: () => {},
    clearWorkAndReturnIntent: () => {},
    activeWorldKey: () => 'w1',
    syncDimension: () => {},
    cancelJob: async () => {},
    listeners: { onReadiness: () => {} },
  });
  coordinator.guard.epoch = 1;
  coordinator.guard.state = 'ready';
  // Case A: no inbound damage attribution -> explicit 'unknown', separate lastActionIssue
  coordinator.handleLifecycle({ type: 'death', epoch: 1, deathPos: { x: 1, y: 24, z: 2 }, deathDimension: 'overworld' });
  const deathEvA = emittedEvents.find((e) => e.type === 'death');
  assert.equal(deathEvA.data.deathCause, 'unknown', 'death without inbound damage evidence must report explicit unknown, not paused_by_reflex');
  assert.equal(deathEvA.data.lastActionIssue, 'paused_by_reflex', 'lastActionIssue must be recorded in its own field');

  // Case B: inbound damage attribution present -> preserved cleanly
  emittedEvents.length = 0;
  coordinator.guard.epoch = 2;
  coordinator.guard.state = 'ready';
  coordinator.handleLifecycle({ type: 'death', epoch: 2, deathCause: 'drowning', deathPos: { x: 1, y: 24, z: 2 }, deathDimension: 'overworld' });
  const deathEvB = emittedEvents.find((e) => e.type === 'death');
  assert.equal(deathEvB.data.deathCause, 'drowning');
});

test('W1-4: MetricsTracker separates interrupted-confirmed writes from sent_unknown and extractCapSubAction buckets mc.move', () => {
  const mt = new MetricsTracker();
  // Interrupted mc.move with confirmed effects must NOT pollute sent_unknown or true_unknown_count
  mt.recordCapability({
    id: 'mc.move',
    sub: extractCapSubAction('mc.move', { work: { op: 'place', targets: [{ x: 1, y: 64, z: 1 }] } }),
    kind: 'write',
    durationMs: 120,
    errorCode: 'INTERRUPTED',
    dispatch: 'sent',
    effects: 'confirmed',
    reason: 'paused_by_reflex',
  });
  assert.equal(mt.v5DispatchEffects.sent_unknown, 0, 'interrupted write with confirmed effects must not count as sent_unknown');
  assert.equal(mt.v5Signals.true_unknown_count, 0, 'interrupted write with confirmed effects must not count as true_unknown');

  assert.equal(extractCapSubAction('mc.move', { work: { op: 'place', targets: [] } }), 'work:place');
  assert.equal(extractCapSubAction('mc.move', { work: { op: 'dig', targets: [] } }), 'work:dig');
  assert.equal(extractCapSubAction('mc.move', { to: { x: 1, y: 64, z: 1 } }), 'to');
  assert.equal(extractCapSubAction('mc.move', { entityId: 9 }), 'entity');
  assert.equal(extractCapSubAction('mc.move', { surface: true }), 'swim');
  assert.equal(extractCapSubAction('mc.move', { awayFrom: { x: 0, y: 64, z: 0 } }), 'escape');
});

test('W1-5: WorldQuery.findBlocks yields on skipped sections within budget and reports maxSyncSliceMs', async () => {
  const columns = new Map();
  // Create a large mostly-empty world with many skipped sections (radius 64)
  const bot = {
    entity: { position: { x: 0.5, y: 64, z: 0.5 } },
    game: { dimension: 'overworld', minY: -64, height: 384 },
    registry: mcData,
    world: {
      getColumn: (cx, cz) => columns.get(`${cx},${cz}`) ?? null,
    },
  };
  const wq = new WorldQuery({ bot, mcData });
  const res = await wq.findBlocks({
    names: ['diamond_ore'],
    radius: 64,
    limit: 5,
    yieldBudgetMs: 1,
    yieldSections: 4,
  });
  assert.equal(typeof res.coverage?.maxSyncSliceMs, 'number', 'coverage must report maxSyncSliceMs');
  assert.ok(res.coverage.maxSyncSliceMs >= 0);
  assert.ok((res.coverage.yieldCount ?? 0) >= 1, `large skipped-section scan must yield cooperatively, got yieldCount=${res.coverage.yieldCount}`);
});
