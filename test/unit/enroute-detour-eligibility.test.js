import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import minecraftData from 'minecraft-data';

import { MineflayerAdapter } from '#dist/body/mineflayer-adapter.js';
import { driverOperation } from '#dist/body/driver/driver-actions.js';
import { executeMove } from '#dist/body/v5/move-executor.js';
import { TerrainView } from '#dist/body/navigation/index.js';
import {
  ActionArbiter,
  DEFAULT_DETOUR_BUDGET_MS,
  EnrouteJourneyTracker,
  evaluateEnrouteDetourCandidate,
} from '#dist/daemon/index.js';
import { BlockWritePolicy } from '#dist/policy/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

const mcData = minecraftData('1.20.1');

const WORLD_KEY = 'world-local';
const ORIGIN = { x: 0, y: 64, z: 0 };
const HOME = { x: 100, y: 64, z: 0 };
const FARM_GROUND = { x: 44, y: 63, z: 4 };
const FARM_AREA = { min: { x: 44, y: 63, z: 4 }, max: { x: 45, y: 63, z: 5 } };

function makeBody({ pos = { x: 40, y: 64, z: 0 }, wheatAge = 7, harvestBlock = 'wheat', inventory, emptySlots, health = 20, food = 20, threats = [], protectedZones = [] } = {}) {
  const body = new FakeBodyAdapter({
    position: pos,
    inventory: inventory ?? { iron_pickaxe: 1, raw_iron: 16 },
    health,
    food,
  });
  body.setEpoch(1);
  for (let x = FARM_AREA.min.x; x <= FARM_AREA.max.x; x++) {
    for (let z = FARM_AREA.min.z; z <= FARM_AREA.max.z; z++) {
      body.setBlock({ x, y: 63, z }, 'farmland');
      body.setBlock({ x, y: 64, z }, harvestBlock, harvestBlock === 'wheat' ? { age: wheatAge } : null);
    }
  }
  const policy = new BlockWritePolicy();
  policy.setWorldScope({ worldKey: WORLD_KEY, verified: true });
  if (protectedZones.length > 0) {
    policy.setWorldProtectionZones(protectedZones);
  }
  body.blockPolicy = policy;
  const origSnap = body.snapshot.bind(body);
  body.snapshot = () => ({ ...origSnap(), threats });
  if (typeof emptySlots === 'number') {
    const origSlots = body.slotSnapshot.bind(body);
    body.slotSnapshot = () => ({ ...origSlots(), emptySlots });
  }
  return body;
}

const HARVEST_CANDIDATE = {
  id: 'harvest_wheat',
  mode: 'playbook',
  invocation: {
    mode: 'playbook',
    playbook: 'tend',
    params: { action: 'harvest', crop: 'wheat', area: FARM_AREA, replant: true },
  },
};

test('Journey identity anchors to original destination; replans/pauses preserve quota, budget, and askedOpportunities', () => {
  const tracker = new EnrouteJourneyTracker();
  const j1 = tracker.beginOrContinueJourney({
    originPos: ORIGIN,
    destinationPos: HOME,
    dimension: 'overworld',
    epoch: 1,
    stopGeneration: 0,
    now: 1_000,
  });
  assert.equal(j1.detourBudgetMs, DEFAULT_DETOUR_BUDGET_MS);
  assert.equal(j1.detoursTaken, 0);
  assert.equal(j1.maxDetoursPerJourney, 1);
  assert.equal(tracker.markOpportunityAsked(j1.journeyId, 'wheat:44,64,4'), true);
  assert.equal(tracker.markOpportunityAsked(j1.journeyId, 'wheat:44,64,4'), false);

  // Consume detour time and quota, then simulate repeated obstacle replans & short pauses toward same HOME.
  tracker.recordDetourResult(j1.journeyId, { consumedMs: 12_500, tookDetour: true, candidateId: 'harvest_wheat', now: 13_500 });
  const jReplan1 = tracker.beginOrContinueJourney({
    originPos: { x: 46, y: 64, z: 3 },
    destinationPos: { x: 100, y: 64, z: 0 },
    dimension: 'overworld',
    epoch: 1,
    stopGeneration: 0,
    now: 14_000,
  });
  tracker.recordReplan(jReplan1.journeyId, 'obstacle_avoidance', 15_000);
  tracker.recordReplan(jReplan1.journeyId, 'paused_by_reflex', 16_000);

  assert.equal(jReplan1.journeyId, j1.journeyId, 'replanning to same destination stays on same journey');
  assert.equal(jReplan1.detoursTaken, 1, 'replanning must NOT reset detoursTaken');
  assert.equal(tracker.getRemainingDetourBudgetMs(jReplan1), 17_500, 'replanning must NOT refresh detourBudgetMs');
  assert.equal(tracker.hasAskedOpportunity(jReplan1.journeyId, 'wheat:44,64,4'), true, 'replanning must NOT clear askedOpportunities');
  assert.equal(tracker.canTakeAnotherDetour(jReplan1), false);
  assert.ok(jReplan1.replans >= 3);

  // Moving to a genuinely different destination starts a fresh journey.
  const jOther = tracker.beginOrContinueJourney({
    originPos: HOME,
    destinationPos: { x: 220, y: 64, z: -40 },
    dimension: 'overworld',
    epoch: 1,
    stopGeneration: 0,
    now: 20_000,
  });
  assert.notEqual(jOther.journeyId, j1.journeyId);
  assert.equal(jOther.detoursTaken, 0);
  assert.equal(tracker.getRemainingDetourBudgetMs(jOther), DEFAULT_DETOUR_BUDGET_MS);
});

test('Eligible on-the-way mature wheat detour passes shared #46 screening + live crop check within 30s budget', () => {
  const tracker = new EnrouteJourneyTracker();
  const journey = tracker.beginOrContinueJourney({
    originPos: ORIGIN, destinationPos: HOME, dimension: 'overworld', epoch: 1, stopGeneration: 0, now: 1_000,
  });
  const body = makeBody({ pos: { x: 40, y: 64, z: 0 }, wheatAge: 7 });

  const verdict = evaluateEnrouteDetourCandidate(HARVEST_CANDIDATE, {
    journey,
    tracker,
    body,
    currentEpoch: 1,
    worldKey: WORLD_KEY,
    dimension: 'overworld',
    now: 2_000,
    requiredFreeSlots: 1,
  });

  assert.equal(verdict.eligible, true, JSON.stringify(verdict));
  assert.ok(verdict.extraTimeMs <= DEFAULT_DETOUR_BUDGET_MS);
  assert.equal(verdict.matureCropCount, 4);
  assert.deepEqual(verdict.rejoinPos, { x: 44, y: 64, z: 0 });
});

test('Skips detour when too far (>30s), urgent/hazard, protected farmland, immature/harvested crop, or space conflict', () => {
  const tracker = new EnrouteJourneyTracker();
  const baseJourney = () => tracker.beginOrContinueJourney({
    originPos: ORIGIN, destinationPos: HOME, dimension: 'overworld', epoch: 1, stopGeneration: 0, now: 1_000,
  });

  // 1. Too far off route (>30s extra time)
  const farArea = { min: { x: 44, y: 63, z: 62 }, max: { x: 45, y: 63, z: 63 } };
  const farBody = makeBody({ pos: { x: 40, y: 64, z: 0 } });
  for (let x = farArea.min.x; x <= farArea.max.x; x++) {
    for (let z = farArea.min.z; z <= farArea.max.z; z++) {
      farBody.setBlock({ x, y: 63, z }, 'farmland');
      farBody.setBlock({ x, y: 64, z }, 'wheat', { age: 7 });
    }
  }
  const farRes = evaluateEnrouteDetourCandidate(
    { id: 'far_wheat', mode: 'playbook', invocation: { mode: 'playbook', playbook: 'tend', params: { action: 'harvest', crop: 'wheat', area: farArea } } },
    { journey: baseJourney(), tracker, body: farBody, currentEpoch: 1, worldKey: WORLD_KEY, dimension: 'overworld', now: 2_000 },
  );
  assert.equal(farRes.eligible, false);
  assert.ok(['insufficient_time_window', 'detour_too_far'].includes(farRes.reason), farRes.reason);

  // 2. Urgent travel / low health / hostile threat
  const urgentJourney = tracker.beginOrContinueJourney({
    originPos: ORIGIN, destinationPos: { x: 110, y: 64, z: 0 }, dimension: 'overworld', epoch: 1, stopGeneration: 0, urgent: true, now: 3_000,
  });
  const urgentRes = evaluateEnrouteDetourCandidate(HARVEST_CANDIDATE, {
    journey: urgentJourney, tracker, body: makeBody(), currentEpoch: 1, worldKey: WORLD_KEY, dimension: 'overworld', now: 3_100,
  });
  assert.equal(urgentRes.eligible, false);
  assert.equal(urgentRes.reason, 'urgent_travel');

  const threatRes = evaluateEnrouteDetourCandidate(HARVEST_CANDIDATE, {
    journey: baseJourney(), tracker, body: makeBody({ threats: [{ id: 9, name: 'creeper', hostile: true, distance: 6 }] }),
    currentEpoch: 1, worldKey: WORLD_KEY, dimension: 'overworld', now: 3_200,
  });
  assert.equal(threatRes.eligible, false);
  assert.equal(threatRes.reason, 'hostile_threat_nearby');

  // 3. Protected farmland via BlockWritePolicy
  const protectedBody = makeBody({
    protectedZones: [{ id: 'farm-prot', worldKey: WORLD_KEY, dimension: 'overworld', label: 'home', min: { x: 40, y: 60, z: 0 }, max: { x: 50, y: 70, z: 10 } }],
  });
  const protRes = evaluateEnrouteDetourCandidate(HARVEST_CANDIDATE, {
    journey: baseJourney(), tracker, body: protectedBody, currentEpoch: 1, worldKey: WORLD_KEY, dimension: 'overworld', now: 3_300,
  });
  assert.equal(protRes.eligible, false);
  assert.ok(['protected_region', 'world_zone_write_denied'].includes(protRes.reason), protRes.reason);

  // 4. Immature crop (age 4 < 7) and already harvested (air)
  const immatureRes = evaluateEnrouteDetourCandidate(HARVEST_CANDIDATE, {
    journey: baseJourney(), tracker, body: makeBody({ wheatAge: 4 }), currentEpoch: 1, worldKey: WORLD_KEY, dimension: 'overworld', now: 3_400,
  });
  assert.equal(immatureRes.eligible, false);
  assert.equal(immatureRes.reason, 'crop_not_mature');

  const emptyCropRes = evaluateEnrouteDetourCandidate(HARVEST_CANDIDATE, {
    journey: baseJourney(), tracker, body: makeBody({ harvestBlock: 'air' }), currentEpoch: 1, worldKey: WORLD_KEY, dimension: 'overworld', now: 3_500,
  });
  assert.equal(emptyCropRes.eligible, false);
  assert.equal(emptyCropRes.reason, 'target_state_changed');

  // 5. Inventory / free-slot conflict
  const fullBagRes = evaluateEnrouteDetourCandidate(HARVEST_CANDIDATE, {
    journey: baseJourney(), tracker, body: makeBody({ emptySlots: 0 }), currentEpoch: 1, worldKey: WORLD_KEY, dimension: 'overworld', now: 3_600,
    requiredFreeSlots: 1,
  });
  assert.equal(fullBagRes.eligible, false);
  assert.equal(fullBagRes.reason, 'insufficient_free_slots');
});

test('classifyOpportunityTiming distinguishes in_window, ahead, missed_backtrack, and too_far for #48/#49', () => {
  const tracker = new EnrouteJourneyTracker();
  const journey = tracker.beginOrContinueJourney({
    originPos: ORIGIN, destinationPos: HOME, dimension: 'overworld', epoch: 1, stopGeneration: 0, now: 1_000,
  });
  assert.equal(tracker.classifyOpportunityTiming(journey, { x: 40, y: 64, z: 0 }, { x: 44, y: 64, z: 4 }), 'in_window');
  assert.equal(tracker.classifyOpportunityTiming(journey, { x: 0, y: 64, z: 0 }, { x: 50, y: 64, z: 4 }), 'ahead');
  assert.equal(tracker.classifyOpportunityTiming(journey, { x: 60, y: 64, z: 0 }, { x: 40, y: 64, z: 0 }), 'missed_backtrack');
  assert.equal(tracker.classifyOpportunityTiming(journey, { x: 40, y: 64, z: 0 }, { x: 44, y: 64, z: 62 }), 'too_far');
});

function makeMoveJourneyRig({ runNav }) {
  const blockAt = (p) => {
    const solid = p.y < 64;
    const name = solid ? 'stone' : 'air';
    return {
      name, position: { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) },
      stateId: mcData.blocksByName[name].defaultState, diggable: solid,
      boundingBox: solid ? 'block' : 'empty', shapes: solid ? [[0, 0, 0, 1, 1, 1]] : [], properties: {},
    };
  };
  const bot = Object.assign(new EventEmitter(), {
    entity: { position: { x: 0.5, y: 64, z: 0.5 }, velocity: { x: 0, y: 0, z: 0 }, onGround: true, width: 0.6, height: 1.8, eyeHeight: 1.62 },
    game: { dimension: 'overworld' }, health: 20, entities: {},
    clearControlStates() {}, setControlState() {}, async look() {},
  });
  const driver = Object.assign(new EventEmitter(), {
    epoch: 1, dimension: () => 'overworld', blockAt, observedBlock: blockAt,
    isFullBlock: (n) => n === 'stone', toolSnapshot: () => ({ usableTools: [] }),
    authoritativeCount: () => 0, verifier: { isWriteLocked: () => false, isUncertain: () => false },
    bot, session: { bot, writeGeneration: 0, tactical: {} },
    controls: new AbortController(), ledger: { item: () => null },
    _cancelSmoothGaze() {}, track: (p) => p, _navigationTimingCtx: () => ({}),
    terrain: () => terrain, _navigationHost: () => host,
    operation: (...args) => driverOperation(driver, ...args),
    v5Move: (...args) => executeMove(driver, ...args),
    runNavigation: (goal, spec, op) => runNav({ goal, spec, op, bot }),
  });
  const terrain = new TerrainView(driver);
  const host = { ...driver, body: driver, bot, terrain, now: () => performance.now(), controls: { control() {}, clear() {} }, worldQuery: { sectionRev: 1 }, data: mcData };
  const adapter = new MineflayerAdapter();
  adapter.epoch = 1;
  adapter.driver = driver;
  const arbiter = new ActionArbiter(adapter);
  const lease = arbiter.acquire('enroute-move', 1);
  return {
    bot, lease, arbiter,
    move: (args, extraCtx = {}) => arbiter.execute(lease, true, (ctx) => adapter.execute('mc.move', { route: 'wilderness', maxBreak: 4, maxPlace: 2, timeoutMs: 20_000, ...args }, { ...ctx, ...extraCtx })),
  };
}

test('Real executeMove + JourneyOrchestrator: clean enroute_detour_yield preserves edits and replans do not reset quota', async () => {
  const tracker = new EnrouteJourneyTracker();
  const journey = tracker.beginOrContinueJourney({
    originPos: ORIGIN, destinationPos: HOME, dimension: 'overworld', epoch: 1, stopGeneration: 0, now: 1_000,
  });

  const boundaries = [];
  let legCalls = 0;
  const rig = makeMoveJourneyRig({
    runNav: async ({ bot, spec }) => {
      legCalls += 1;
      assert.ok(spec.maxBreak <= 4 && spec.maxPlace <= 2, 'edit budgets must never expand');
      if (legCalls === 1) {
        // Obstacle avoidance / stuck replan with partial progress (does NOT refresh quota)
        bot.entity.position = { x: 22.5, y: 64, z: 1.5 };
        return { reached: false, reason: 'stuck', pos: { ...bot.entity.position }, effects: 'partial', edits: { broken: 1, placed: 0, opened: 0 } };
      }
      // Leg 2 brings bot near wheat field at x=44
      bot.entity.position = { x: 44.5, y: 64, z: 0.5 };
      return { reached: true, pos: { ...bot.entity.position }, effects: 'confirmed', edits: { broken: 0, placed: 1, opened: 0 } };
    },
  });

  const res = await rig.move(
    { to: HOME },
    {
      onLegBoundary: (info) => {
        boundaries.push(info);
        if (info.replans > 0) tracker.recordReplan(journey.journeyId, 'stuck');
        if (info.pos.x >= 40) return 'yield_for_detour';
        return 'continue';
      },
    },
  );

  assert.equal(legCalls, 2);
  assert.equal(boundaries.length, 2);
  assert.equal(res.reached, false);
  assert.equal(res.reason, 'enroute_detour_yield');
  assert.equal(res.effects, 'partial', 'prior confirmed edits preserved as partial, never unknown');
  assert.deepEqual(res.edits, { broken: 1, placed: 1, opened: 0 });
  assert.ok(journey.replans >= 1);
  assert.equal(journey.detoursTaken, 0, 'yielding for detour does not corrupt journey identity');
});

