import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const mcData = require('minecraft-data')('1.20.1');

import { AUTONOMY_TIERS, ANCHOR_KINDS, AutonomyStack, StopLatch } from '../../dist/body/autonomy-stack.js';
import { evaluateDefenseIntent, createCombatEpisodeStore } from '../../dist/body/combat/defense-adapter.js';
import { buildEncounterPreview, createEncounterLeashChecker } from '../../dist/body/combat/encounter-preview.js';
import { TerrainView } from '../../dist/body/navigation/index.js';
import { bindEntityAndCombatEvents } from '../../dist/body/protocol/event-bridge-entities.js';
import { resetDriverSessionState } from '../../dist/body/protocol/event-bridge-session.js';
import { DriverReflexObserver } from '../../dist/body/reflex/driver-reflex-observer.js';
import { isUrgentWorldMoment } from '../../dist/daemon/event-log.js';
import { OwnerChatController } from '../../dist/daemon/owner-chat.js';
import { WindowTransport } from '../../dist/body/inventory/window-transport.js';
import { DamageWindowTracker } from '../../dist/body/world-query/threat-sample.js';

function makeFlatTerrain() {
  const blockAt = (pos) => {
    const y = Math.floor(pos.y);
    const name = y <= 63 ? 'stone' : 'air';
    const def = mcData.blocksByName[name];
    return {
      name,
      position: { x: Math.floor(pos.x), y, z: Math.floor(pos.z) },
      stateId: def?.defaultState ?? 0,
      hardness: def?.hardness ?? 1.5,
      diggable: name !== 'air',
      boundingBox: name === 'air' ? 'empty' : 'block',
      shapes: name === 'air' ? [] : [[0, 0, 0, 1, 1, 1]],
    };
  };
  return new TerrainView({
    epoch: 1,
    dimension: () => 'overworld',
    blockAt,
    observedBlock: blockAt,
    isFullBlock: (n) => n !== 'air',
    verifier: { isWriteLocked: () => false, isUncertain: () => false },
  });
}

test('Batch 2.1: bindEntityAndCombatEvents records owner melee & projectile attackers, filters players/pets, and emits owner_under_attack', () => {
  const bot = new EventEmitter();
  const channel = new EventEmitter();
  bot.entity = { id: 1, name: 'player', position: { x: 0.5, y: 64, z: 0.5 } };
  bot.entities = {
    1: bot.entity,
    10: { id: 10, type: 'player', username: 'Steve', uuid: 'owner-uuid', position: { x: 4, y: 64, z: 0 }, isValid: true },
    20: { id: 20, type: 'mob', name: 'zombie', position: { x: 5, y: 64, z: 0 }, isValid: true },
    21: { id: 21, type: 'mob', name: 'skeleton', position: { x: 10, y: 64, z: 0 }, isValid: true },
    22: { id: 22, type: 'projectile', name: 'arrow', shooterId: 21, position: { x: 6, y: 65, z: 0 }, isValid: true },
    23: { id: 23, type: 'mob', name: 'wolf', tamed: true, ownerUUID: 'owner-uuid', position: { x: 4, y: 64, z: 1 }, isValid: true },
    24: { id: 24, type: 'player', username: 'Friend', uuid: 'other-uuid', position: { x: 4, y: 64, z: -1 }, isValid: true },
  };
  const driver = {
    epoch: 1,
    data: mcData,
    ledger: { seq: 1, windowGeneration: 0, armorSeq: 0, item: () => null },
    ownerRegistry: { isOwner: ({ uuid, name }) => uuid === 'owner-uuid' || name === 'Steve' },
    autonomy: { clearDropBackoff: () => {} },
    _createGeometrySetFacade: () => ({}),
  };
  const session = resetDriverSessionState(driver, new WindowTransport(driver), {
    bot, controller: new AbortController(), removers: [], damageTracker: new DamageWindowTracker(),
  }, 'connect');
  const events = [];
  let reflexCount = 0;
  const bindCtx = {
    driver,
    windowTransport: new WindowTransport(driver),
    reflexObserver: {
      markRelated: () => {},
      foregroundAnchors: () => [],
      ownOxygenLevel: () => 20,
    },
    session,
    bot,
    channel,
    proto: { entityStatus: { DEATH: 3, SHIELD_DISABLE: 30 } },
    on: (em, ev, fn) => em?.on(ev, fn),
    event: (type, payload) => events.push({ type, payload }),
    sendReflex: () => { reflexCount++; },
    recordCatchWarning: () => {},
  };
  bindEntityAndCombatEvents(bindCtx);

  // Melee hit on owner (sourceCauseId = 20 + 1 in MC 1.20.1 VarInt encoding -> 21)
  channel.emit('damage_event', { entityId: 10, sourceCauseId: 21, sourceDirectId: 21, sourceTypeId: 1 });
  assert.equal(session.ownerAttackers.has(20), true);
  assert.ok(reflexCount >= 1);
  assert.equal(events.some((e) => e.type === 'environment' && e.payload.type === 'owner_under_attack' && e.payload.attackerId === 20), true);

  // Ranged arrow hit: sourceCauseId missing/arrow -> falls back to direct arrow's shooterId (21), never stores arrow (22)
  channel.emit('damage_event', { entityId: 10, sourceCauseId: 0, sourceDirectId: 23, sourceTypeId: 2 });
  assert.equal(session.ownerAttackers.has(21), true);
  assert.equal(session.ownerAttackers.has(22), false);

  // Tamed wolf & player must NEVER be added to ownerAttackers
  channel.emit('damage_event', { entityId: 10, sourceCauseId: 24, sourceDirectId: 24, sourceTypeId: 1 });
  channel.emit('damage_event', { entityId: 10, sourceCauseId: 25, sourceDirectId: 25, sourceTypeId: 1 });
  assert.equal(session.ownerAttackers.has(23), false);
  assert.equal(session.ownerAttackers.has(24), false);
});

test('Batch 2.2: foreground preemption -> DriverReflexObserver -> AutonomyStack -> CombatEncounter engages owner attacker across WORK leash', () => {
  const terrain = makeFlatTerrain();
  const bot = new EventEmitter();
  const stoneSword = { name: 'stone_sword', type: mcData.itemsByName.stone_sword.id, count: 1, slot: 36 };
  bot.entity = {
    id: 1, name: 'player', position: { x: 0.5, y: 64, z: 0.5 }, velocity: { x: 0, y: 0, z: 0 },
    onGround: true, width: 0.6, height: 1.8, eyeHeight: 1.62, isInWater: false, effects: {},
  };
  bot.game = { dimension: 'overworld' };
  bot.health = 20;
  bot.food = 20;
  bot.oxygenLevel = 20;
  bot.quickBarSlot = 0;
  bot.heldItem = stoneSword;
  const slots = Array(46).fill(null);
  slots[36] = stoneSword;
  bot.inventory = { slots };
  bot.entities = {
    1: bot.entity,
    10: { id: 10, type: 'player', username: 'Steve', uuid: 'owner-uuid', position: { x: 18, y: 64, z: 0 }, isValid: true },
    20: { id: 20, type: 'mob', name: 'zombie', position: { x: 19, y: 64, z: 0 }, isValid: true },
  };
  const stack = new AutonomyStack();
  stack.setEpoch(1);
  stack.ensureSlotRules();
  // Historical tight WORK leash of radius 4 centered at (0, 64, 0) — attacker at x=19 is well outside WORK leash!
  stack.setAnchor(ANCHOR_KINDS.WORK, { pos: { x: 0.5, y: 64, z: 0.5 }, radius: 4, dimension: 'overworld', source: 'gather' });
  const stopLatch = new StopLatch();

  const driver = {
    epoch: 1,
    stopGeneration: 0,
    autoDefend: true,
    bot,
    dimension: () => 'overworld',
    profile: { name: 'local', defensiveEditAllowance: 0 },
    data: mcData,
    ledger: { seq: 1, armorSeq: 0, windowGeneration: 0, revision: '1', slots: new Map([[36, stoneSword]]), counts: new Map([['stone_sword', 1]]), item: (slot) => (slot === 36 ? stoneSword : null) },
    autonomy: stack,
    stopLatch,
    ownerRegistry: { isOwner: ({ uuid, name }) => uuid === 'owner-uuid' || name === 'Steve' },
    terrain: () => terrain,
    geometry: () => ({ entityDistance: (pose, ent) => ({ distance: Math.hypot((pose?.feet?.x ?? 0.5) - ent.position.x, (pose?.feet?.z ?? 0.5) - ent.position.z), visible: true }) }),
    workPose: () => ({ feet: { x: 0.5, y: 64, z: 0.5 }, width: 0.6, height: 1.8, eyeHeight: 1.62 }),
    worldQuery: { sectionRev: 1, localSectionRev: () => 1 },
    pending: new Set(),
    _hostArbiter: { lease: { epoch: 1, tier: AUTONOMY_TIERS.COGNITIVE_TASK, jobId: 'gather', signal: new AbortController().signal } },
    _emitReadinessIfChanged: () => {},
    _releaseActiveHold: () => true,
    _createGeometrySetFacade: () => ({}),
    activeLeash: () => stack.resolveActiveLeash({ profile: 'local', dimension: 'overworld', epoch: 1, stopGeneration: 0 }),
    recentAttackers: (s, b, now) => observer.recentAttackers(s, b, now),
    droppedItems: () => [],
    itemCooldownRemainingMs: () => 0,
    ownAirSupply: () => 300,
    ownOxygenLevel: () => 20,
    authoritativeItems: () => [stoneSword],
  };
  const session = resetDriverSessionState(driver, new WindowTransport(driver), {
    bot, controller: new AbortController(), removers: [], damageTracker: new DamageWindowTracker(),
  }, 'connect');
  session.gate = { done: true };
  session.ownerAttackers.set(20, { at: Date.now(), ownerId: 10, ownerName: 'Steve', entity: bot.entities[20] });
  session.lastOwnerDamageAt = Date.now();
  driver.session = session;
  const observer = new DriverReflexObserver(driver);

  const emitted = [];
  observer.observeReflex(session, bot, Date.now(), (ev, data) => emitted.push({ ev, data }), { forceEval: true });
  const reflexEv = emitted.find((e) => e.ev === 'reflex');
  assert.ok(reflexEv, 'observeReflex must emit owner defense reflex even while foreground gather is active outside WORK leash');
  assert.equal(reflexEv.data.tier, AUTONOMY_TIERS.COMBAT_DEFENSE);
  assert.equal(reflexEv.data.reason, 'owner_under_attack');
  assert.equal(reflexEv.data.args.entityId, 20);

  const preempt = observer.canPreemptCombatTarget({ targetId: 20, reason: 'owner_under_attack' });
  assert.equal(preempt.allowed, true);
  assert.equal(preempt.threatLevel, 'IMMEDIATE_LETHAL');

  const resampled = observer.resampleReflex({ targetId: 20, reason: 'owner_under_attack' });
  assert.ok(resampled);
  assert.equal(resampled.tier, AUTONOMY_TIERS.COMBAT_DEFENSE);

  // Verify CombatEncounter preview engages target 20 without getting clipped by WORK leash or retreating unarmored
  const preview = buildEncounterPreview({
    driver,
    session,
    op: { bot, guard: () => {}, signal: new AbortController().signal, epoch: 1, isReflex: true },
    opts: { radius: 24, ownerDefense: true, bypassWorkLeash: true, entityId: 20 },
    botWithEntity: bot,
    fight: { epoch: 1, generation: 0, tracker: { isClosed: () => false }, closed: new Set(), preview: () => null },
    episodeStore: createCombatEpisodeStore(stack.unreachableCache),
    unreachableCache: stack.unreachableCache,
    inv: { getItems: () => [stoneSword], currentHeld: () => stoneSword, weaponName: () => 'stone_sword', slotRev: () => 1, offhandShield: () => false, handSlotOf: () => 36 },
    epoch: 1,
    generation: 0,
    area: true,
    seedId: 20,
    radius: 24,
    requestedMode: 'auto',
    defs: mcData.entitiesByName,
    inside: createEncounterLeashChecker(driver, bot, null),
    stepEvaluator: undefined,
    valid: (e) => Boolean(e && e.isValid !== false),
    clock: () => Date.now(),
    observeWeapon: () => {},
    cooldownRemainingMs: () => 0,
    focusId: 20,
    meleeFallback: null,
    committed: null,
    recovering: false,
    postStrike: null,
    footworkRetreatBlocked: false,
    cacheState: { current: null },
  });
  assert.equal(preview?.disposition, 'fight');
  assert.equal(preview?.target?.entity.id, 20);
});

test('Batch 2.3: unarmored bot with stone_sword fights 1-2 zombies proactively, retreats vs 3 or low HP, and never provokes neutrals', () => {
  const stoneSword = { name: 'stone_sword', type: mcData.itemsByName.stone_sword.id, count: 1, slot: 36 };
  const intent1 = evaluateDefenseIntent({
    pos: { x: 0.5, y: 64, z: 0.5 },
    hp: 20,
    food: 20,
    items: [stoneSword],
    equipment: { hand: stoneSword },
    entitiesByName: mcData.entitiesByName,
    threats: [{ id: 1, name: 'zombie', type: 'mob', pos: { x: 5, y: 64, z: 0.5 }, hasLineOfSight: true }],
  });
  assert.equal(intent1.disposition, 'fight', 'holding stone_sword unarmored vs 1 zombie must fight instead of fleeing');

  const intentSwarm = evaluateDefenseIntent({
    pos: { x: 0.5, y: 64, z: 0.5 },
    hp: 10,
    food: 20,
    items: [stoneSword],
    equipment: { hand: stoneSword },
    entitiesByName: mcData.entitiesByName,
    threats: [
      { id: 1, name: 'zombie', type: 'mob', pos: { x: 3, y: 64, z: 0.5 }, hasLineOfSight: true },
      { id: 2, name: 'zombie', type: 'mob', pos: { x: 4, y: 64, z: 1.5 }, hasLineOfSight: true },
      { id: 3, name: 'zombie', type: 'mob', pos: { x: 4, y: 64, z: -0.5 }, hasLineOfSight: true },
    ],
  });
  assert.notEqual(intentSwarm.disposition, 'fight', 'swarm of 3 zombies at hp=10 unarmored must retreat');

  // Neutral mobs (iron_golem, unprovoked wolf) must not become combat targets
  const intentNeutral = evaluateDefenseIntent({
    pos: { x: 0.5, y: 64, z: 0.5 },
    hp: 20,
    food: 20,
    items: [stoneSword],
    equipment: { hand: stoneSword },
    entitiesByName: mcData.entitiesByName,
    threats: [{ id: 5, name: 'iron_golem', type: 'mob', pos: { x: 4, y: 64, z: 0.5 }, hasLineOfSight: true }],
  });
  assert.notEqual(intentNeutral.disposition, 'fight');
});

test('Batch 2.4: OwnerChatManager converts owner_under_attack into urgent world_moment', async () => {
  const moments = [];
  const chat = new OwnerChatController({
    clock: () => 100_000,
    emitWorldMoment: (p) => moments.push(p),
    getBody: () => ({ snapshot: () => ({ pos: { x: 0, y: 64, z: 0 }, dimension: 'overworld', health: 20 }) }),
    getState: () => 'ready',
    getStopLatch: () => ({ halted: false }),
  });
  chat.handleEnvironment({ type: 'owner_under_attack', player: 'Steve', attackerName: 'zombie', attackerId: 20, distance: 6.5 });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(moments.length, 1);
  assert.equal(moments[0].kind, 'owner_under_attack');
  assert.equal(isUrgentWorldMoment({ type: 'world_moment', ...moments[0] }), true);
});
