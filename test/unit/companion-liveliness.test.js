import test from 'node:test';
import assert from 'node:assert/strict';

import { AUTONOMY_TIERS as T, CONNECTION_STATES as C } from '../../dist/contracts/index.js';
import {
  DEFAULT_MOMENT_COOLDOWN_MS,
  DEFAULT_OWNER_AWAY_THRESHOLD_MS,
  OwnerChatController,
  URGENT_MOMENT_COOLDOWN_MS,
  WORLD_MOMENT_TTL_MS,
} from '../../dist/daemon/owner-chat.js';
import { DriverReflexObserver } from '../../dist/body/reflex/driver-reflex-observer.js';
import { AutonomyStack, StopLatch } from '../../dist/body/autonomy-stack.js';
import { TacticalContext } from '../../dist/body/world/tactical-context.js';

const flush = () => new Promise((r) => setImmediate(r));

test('Track E1: OwnerChatController uses responsive cooldowns/TTL and owner replies do not silence moments for full cooldown', async () => {
  assert.equal(DEFAULT_MOMENT_COOLDOWN_MS, 60_000);
  assert.equal(URGENT_MOMENT_COOLDOWN_MS, 20_000);
  assert.equal(WORLD_MOMENT_TTL_MS, 90_000);
  assert.equal(DEFAULT_OWNER_AWAY_THRESHOLD_MS, 25_000);

  let now = 100_000;
  const emitted = [];
  const chat = new OwnerChatController({
    getState: () => C.READY,
    getEpoch: () => 1,
    emitWorldMoment: (m) => emitted.push(m),
    ambientChat: true,
    clock: () => now,
  });

  // Owner reply via say() should NOT block a world_moment 6 seconds later.
  chat.recordSpeech({ lane: 'owner', now });
  now += 6_000;
  chat.handleEnvironment({ type: 'weather', prev: 'clear', weather: 'rain' });
  await flush();
  assert.equal(emitted.length, 1, 'owner reply 6s ago must not silence a new world_moment');
  assert.equal(emitted[0].kind, 'weather');
  assert.equal(emitted[0].expires_at, now + 90_000);
});

test('Track E2: High-significance moments blocked during combat are buffered and flushed when combat clears', async () => {
  let now = 200_000;
  let leaseTier = T.COMBAT_DEFENSE;
  const emitted = [];
  const chat = new OwnerChatController({
    getState: () => C.READY,
    getEpoch: () => 1,
    getArbiter: () => ({ lease: leaseTier != null ? { tier: leaseTier } : null, acquire: () => null, release: () => {} }),
    emitWorldMoment: (m) => emitted.push(m),
    ambientChat: true,
    clock: () => now,
  });

  chat.handlePostCombat({ target: 'enderman', killed: true, killCredit: 'self', episode: 'ep-1' });
  await flush();
  assert.equal(emitted.length, 0, 'must not emit while COMBAT_DEFENSE lease is active');

  // Combat ends -> flushDeferredMoment emits the buffered kill moment!
  leaseTier = null;
  now += 1_500;
  chat.flushDeferredMoment();
  await flush();
  assert.equal(emitted.length, 1, 'buffered post-combat moment must flush after combat clears');
  assert.equal(emitted[0].kind, 'combat_kill');
  assert.equal(emitted[0].subject, 'enderman');
});

test('Track E3: Nether/End biomes and new moment kinds (dimension_enter, respawn_after_death, boss_sighting, low_hp_clutch) emit cleanly', async () => {
  let now = 300_000;
  const emitted = [];
  const chat = new OwnerChatController({
    getState: () => C.READY,
    getEpoch: () => 1,
    emitWorldMoment: (m) => emitted.push(m),
    ambientChat: true,
    ambientCooldownMs: 0,
    urgentMomentCooldownMs: 0,
    clock: () => now,
  });

  chat.handleEnvironment({ type: 'biome', biome: 'plains', pos: { x: 0, y: 64, z: 0 } });
  await flush();
  chat.handleEnvironment({ type: 'biome', biome: 'the_end', pos: { x: 100, y: 60, z: 0 } });
  await flush();
  assert.equal(emitted.at(-1)?.kind, 'biome');
  assert.equal(emitted.at(-1)?.subject, 'the_end');

  now += 1000;
  chat.handleDimensionEnter({ dimension: 'the_end', prevDimension: 'overworld', pos: { x: 100, y: 50, z: 0 } });
  await flush();
  assert.equal(emitted.at(-1)?.kind, 'dimension_enter');
  assert.equal(emitted.at(-1)?.subject, 'the_end');

  now += 1000;
  chat.handleRespawnAfterDeath({ deathCause: 'enderman', deathPos: { x: 10, y: 60, z: 10 }, dimension: 'overworld' });
  await flush();
  assert.equal(emitted.at(-1)?.kind, 'respawn_after_death');
  assert.equal(emitted.at(-1)?.subject, 'enderman');

  now += 1000;
  chat.handleBossSighting({ name: 'ender_dragon', entityId: 77, pos: { x: 0, y: 80, z: 0 } });
  await flush();
  assert.equal(emitted.at(-1)?.kind, 'boss_sighting');
  assert.equal(emitted.at(-1)?.subject, 'ender_dragon');

  now += 1000;
  chat.handleLowHpClutch({ health: 4, source: 'enderman' });
  await flush();
  assert.equal(emitted.at(-1)?.kind, 'low_hp_clutch');
});

test('Track E4: Idle gaze accepts non-ASCII Chinese player names and ignores occluded far underground mobs', () => {
  const chinesePlayer = {
    id: 42,
    type: 'player',
    username: '小王同学',
    name: '小王同学',
    position: { x: 4, y: 64, z: 0 },
    eyeHeight: 1.62,
    isValid: true,
  };
  const occludedUndergroundZombie = {
    id: 99,
    type: 'mob',
    name: 'zombie',
    position: { x: 0, y: 45, z: 0 }, // 19 blocks underground, not visible
    height: 1.95,
    isValid: true,
  };
  const bot = {
    health: 20,
    food: 20,
    oxygenLevel: 20,
    quickBarSlot: 0,
    usingHeldItem: false,
    entity: {
      id: 1,
      position: { x: 0.5, y: 64, z: 0.5 },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: Math.PI / 2,
      pitch: 0,
      eyeHeight: 1.62,
      width: 0.6,
      height: 1.8,
      onGround: true,
      isInWater: false,
      isInLava: false,
      isOnFire: false,
      effects: {},
    },
    entities: {
      1: null,
      42: chinesePlayer,
      99: occludedUndergroundZombie,
    },
    game: { dimension: 'overworld', gameMode: 'survival' },
    time: { timeOfDay: 1000 },
    inventory: { slots: Array(46).fill(null) },
    players: {},
  };
  bot.entities[1] = bot.entity;

  const airCell = { loaded: true, name: 'air', isAir: true, isSolid: false, isHazard: false, isWater: false, isLava: false, shapes: [] };
  const solidCell = { loaded: true, name: 'stone', isAir: false, isSolid: true, isSolidFloor: true, isIce: false, isHazard: false, isWater: false, isLava: false, shapes: [[0, 0, 0, 1, 1, 1]] };
  const terrainView = {
    at: (p) => (Math.floor(p.y) <= 63 ? solidCell : airCell),
    surfaceAt: (p) => (Math.floor(p.y) === 64 ? 64 : null),
    hasBodyClearance: () => true,
    obstacles: () => [],
    bodyBoxAt: () => [0, 0, 0, 0, 0, 0],
    clearRay: (a, b) => Math.floor(b.y) >= 64,
    cached: function () { return this; },
  };
  let capturedIdle = null;
  const autonomy = new AutonomyStack({ stopLatch: new StopLatch() });
  autonomy.evaluate = ({ obs }) => {
    capturedIdle = obs?.idleChoices ? [...obs.idleChoices] : [];
    return { accepted: false, proposal: null };
  };
  const driver = {
    epoch: 1,
    data: { entitiesByName: { zombie: { category: 'Hostile mobs' } }, foodsByName: {}, blocksByStateId: {} },
    ledger: { seq: 1, armorSeq: 1, windowGeneration: 1, revision: 1, item: () => null },
    stopLatch: { halted: false },
    pending: new Set(),
    profile: { home: null },
    dimension: () => 'overworld',
    terrain: () => terrainView,
    workPose: () => ({ feet: { x: 0.5, y: 64, z: 0.5 }, eye: { x: 0.5, y: 65.62, z: 0.5 }, width: 0.6, height: 1.8, eyeHeight: 1.62 }),
    rawBlock: () => ({ name: 'air' }),
    droppedItems: () => [],
    activeLeash: () => null,
    _emitReadinessIfChanged: () => {},
    autonomy,
  };
  const session = {
    gate: { done: true },
    bot,
    tactical: { due: () => false, read: () => null },
    damageTracker: { lastHp: 20, recordSample: () => 0, snapshot: () => ({ totalLoss: 0, recentEvents: [], netDps: 0, windowMs: 3000 }), summary: () => ({ totalLoss: 0, recentEvents: [], netDps: 0 }) },
    attackers: new Map(),
    _seenHostiles: new Set(),
    _seenCloseHostiles: new Set(),
    _seenFusingCreepers: new Set(),
    cachedLosById: new Map([[42, { visible: true, reachDistance: 3.5 }], [99, { visible: false, reachDistance: 19 }]]),
    attributedDrops: new Map(),
    foregroundAnchors: [],
    entitySpawnKeys: new Map(),
    entitySpawnSeq: 1,
    gazeCandidate: { player: chinesePlayer, pos: { x: 4, y: 64, z: 0 }, since: 1000, seen: 1500 },
    lastGazeAt: 0,
    lastPlayerLosScanAt: 1900,
    lastReflexEvalAt: 0,
    lastThreatSample: null,
  };
  const obs = new DriverReflexObserver(driver);
  obs.observeReflex(session, bot, 2000, () => {}, { forceEval: true });
  assert.ok(Array.isArray(capturedIdle) && capturedIdle.length > 0, 'idleChoices must run when only occluded underground mob exists');
  assert.equal(capturedIdle[0].id, 'mc.look');
  assert.equal(capturedIdle[0].args.entityId, 42, 'must gaze at Chinese-named player 小王同学');
});

test('Review Regression MF2.3: TacticalContext populates visibleBoss flowing into boss_sighting, and low_hp_clutch beats escape significance', async () => {
  const tactical = new TacticalContext();
  const terrain = {
    at: () => ({ loaded: true, name: 'air', isAir: true, isSolid: false, isWater: false, isLava: false, shapes: [] }),
    clearRay: () => true,
  };
  const bot = {
    entity: { position: { x: 0.5, y: 64, z: 0.5 }, yaw: 0, pitch: 0, onGround: true, width: 0.6, height: 1.8, eyeHeight: 1.62 },
    game: { dimension: 'the_end' },
  };
  tactical.sample({
    epoch: 1,
    dimension: 'the_end',
    revision: 1,
    now: 5000,
    entity: bot.entity,
    terrain,
    world: null,
    query: null,
    threatSample: {
      threats: [{ id: 88, name: 'ender_dragon', pos: { x: 10, y: 74, z: 0 }, height: 8 }],
      damageWindow: { events: [] },
    },
    ledger: { items: () => [], slots: new Map(), item: () => null },
    data: { itemsByName: {}, foodsByName: {} },
    drops: [],
    ultrawarm: false,
  });
  const frame = tactical.read(1, 'the_end');
  assert.equal(frame?.threats?.visibleBoss?.name, 'ender_dragon', 'TacticalContext must populate threats.visibleBoss');
  assert.equal(frame?.threats?.visibleBoss?.state, 'visible');

  let now = 500_000;
  const emitted = [];
  const chat = new OwnerChatController({
    getState: () => C.READY,
    getEpoch: () => 1,
    emitWorldMoment: (m) => emitted.push(m),
    ambientChat: true,
    ambientCooldownMs: 0,
    urgentMomentCooldownMs: 0,
    clock: () => now,
  });
  chat.handleTacticalTransition(null, frame);
  await flush();
  assert.equal(emitted.at(-1)?.kind, 'boss_sighting');
  assert.equal(emitted.at(-1)?.subject, 'ender_dragon');

  // Same-tick escape (sig=6) + low_hp_clutch (sig=7): low_hp_clutch MUST win instead of being dropped!
  now += 1000;
  chat.handlePostCombat({ target: 'enderman', escaped: true, episode: 'ep-clutch' });
  chat.handleLowHpClutch({ health: 4, source: 'enderman' });
  await flush();
  assert.equal(emitted.at(-1)?.kind, 'low_hp_clutch', 'low_hp_clutch (sig=7) must outrank escape (sig=6) in the same turn');
});
