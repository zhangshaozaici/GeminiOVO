import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import minecraftData from 'minecraft-data';

import { AUTONOMY_TIERS as T, ERROR_CODES as E } from '../../dist/contracts/index.js';
import { ActionArbiter } from '../../dist/daemon/action-arbiter.js';
import { StopLatch } from '../../dist/body/autonomy-stack.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';
import { MineflayerAdapter } from '../../dist/body/mineflayer-adapter.js';
import { FallWaterReflex } from '../../dist/body/reflex/fall-water.js';
import { MineflayerFallWater } from '../../dist/body/reflex/mineflayer-fall-water.js';

const mcData = minecraftData('1.20.1');
const v3 = (x, y, z) => new Vec3(x, y, z);
const pt = (x, y, z) => ({ x, y, z });
const FULL_SHAPE = [[0, 0, 0, 1, 1, 1]];

const fullTiming = (now, epoch = 1) => ({
  epoch,
  sampleAt: now,
  server_tps: 20,
  clientTickP95Ms: 50,
  ping_ms: 0,
  phaseMs: 50,
  jitterMs: 0,
});

const dryWorld = (p) => (p.y <= 63
  ? { name: 'end_stone', shapes: FULL_SHAPE, properties: {} }
  : { name: 'air', shapes: [], properties: {} });

test('Track D1: prepared phase interrupted by forcedMove/stopControls resets to idle and still pours mid-air', () => {
  const fw = new FallWaterReflex();
  let preparedCalls = 0;
  let poured = false;
  const io = {
    blockAt: dryWorld,
    canWrite: () => true,
    prepare: () => { preparedCalls++; return 'sent'; },
    use: (req) => {
      assert.equal(req.recheck(), true);
      if (req.kind === 'pour') poured = true;
      return 'sent';
    },
  };

  // High altitude with sword held -> enters prepared
  const prep = fw.tick({
    now: 100, epoch: 1, dimension: 'the_end', ultrawarm: false,
    position: v3(0.5, 85, 0.5), velocity: v3(0, -0.7, 0), onGround: false,
    health: 20, enabled: true, allowed: true, owner: 'own',
    heldSlot: 36, bucketSlot: 38, heldName: 'diamond_sword',
    timing: fullTiming(100, 1),
  }, io);
  assert.equal(prep.action, 'prepare');
  assert.equal(fw.phase, 'prepared');
  assert.equal(preparedCalls, 1);

  // Mid-air forcedMove interrupts before pour (leftoverCell is null)
  const inter = fw.interrupt('position_corrected');
  assert.equal(inter.pending, false);
  assert.equal(fw.phase, 'idle', 'pre-pour interrupt must reset to idle, not lock phase=done');

  // Next tick approaching ground with bucket equipped -> must still pour!
  const pour = fw.tick({
    now: 150, epoch: 1, dimension: 'the_end', ultrawarm: false,
    position: v3(0.5, 65.8, 0.5), velocity: v3(0, -0.8, 0), onGround: false,
    health: 20, enabled: true, allowed: true, owner: 'own',
    heldSlot: 38, bucketSlot: 38, heldName: 'water_bucket',
    timing: fullTiming(150, 1),
  }, io);
  assert.equal(pour.action, 'pour');
  assert.equal(poured, true);
});

test('Track D2: passThrough rejects outlined/waterloggable/portal/vine blocks and openSpill checks scoop policy', () => {
  const forbiddenLandingBlocks = [
    { name: 'oak_sign', shapes: [], properties: {} },
    { name: 'torch', shapes: [], properties: {} },
    { name: 'rail', shapes: [], properties: {} },
    { name: 'end_portal', shapes: [], properties: {} },
    { name: 'nether_portal', shapes: [], properties: {} },
    { name: 'vine', shapes: [], properties: {} },
    { name: 'wither_rose', shapes: [], properties: {} },
    { name: 'dandelion', shapes: [], properties: {} },
  ];
  for (const blk of forbiddenLandingBlocks) {
    const fw = new FallWaterReflex();
    const res = fw.tick({
      now: 100, epoch: 1, dimension: 'overworld', ultrawarm: false,
      position: v3(0.5, 65.8, 0.5), velocity: v3(0, -0.7, 0), onGround: false,
      health: 20, enabled: true, allowed: true, owner: 'own',
      heldSlot: 36, bucketSlot: 36, heldName: 'water_bucket',
      timing: fullTiming(100, 1),
    }, {
      blockAt: (p) => {
        if (p.x === 0 && p.z === 0 && p.y === 64) return blk;
        return dryWorld(p);
      },
      canWrite: () => true,
      prepare: () => 'sent',
      use: () => 'sent',
    });
    assert.notEqual(res.action, 'pour', `must not pour onto non-replaceable/outlined block ${blk.name}`);
  }

  // openSpill must veto when pour is allowed but scoop is denied
  const fwScoopVeto = new FallWaterReflex();
  const scoopRes = fwScoopVeto.tick({
    now: 100, epoch: 1, dimension: 'overworld', ultrawarm: false,
    position: v3(0.5, 65.8, 0.5), velocity: v3(0, -0.7, 0), onGround: false,
    health: 20, enabled: true, allowed: true, owner: 'own',
    heldSlot: 36, bucketSlot: 36, heldName: 'water_bucket',
    timing: fullTiming(100, 1),
  }, {
    blockAt: dryWorld,
    canWrite: (_pos, kind) => kind === 'pour',
    prepare: () => 'sent',
    use: () => 'sent',
  });
  assert.notEqual(scoopRes.action, 'pour', 'openSpill must check canWrite(cell, "scoop")');
});

test('Track D3: High-speed fall at 4.65m eye-to-ground distance pours (4.85m reach)', () => {
  // pos.y = 67.0 -> eye.y = 68.62 -> dist to y=64 is 4.62m (>4.35, <=4.85); vy = -3.2 hits ground next tick!
  const fw = new FallWaterReflex();
  const res = fw.tick({
    now: 100, epoch: 1, dimension: 'the_end', ultrawarm: false,
    position: v3(0.5, 67.0, 0.5), velocity: v3(0, -3.2, 0), onGround: false,
    health: 20, enabled: true, allowed: true, owner: 'own',
    heldSlot: 36, bucketSlot: 36, heldName: 'water_bucket',
    timing: fullTiming(100, 1),
  }, {
    blockAt: dryWorld,
    canWrite: () => true,
    prepare: () => 'sent',
    use: (req) => { assert.equal(req.recheck(), true); return 'sent'; },
  });
  assert.equal(res.action, 'pour', 'high-speed fall 1 tick from impact at 4.62m must pour within 4.85m reach');
});

test('Track D4: held===true acquires lease early during fall and releases cleanly on dry landing; shieldRaised without lease self-releases', () => {
  let leaseCount = 0;
  let leaseReleased = 0;
  let deactivated = 0;
  const sess = {
    ended: false,
    dimensionType: 'the_end',
    ultrawarm: false,
    gate: { done: true },
    shieldRaised: true,
    bot: {
      quickBarSlot: 0,
      heldItem: { name: 'water_bucket', count: 1, slot: 36 },
      game: { dimension: 'the_end', gameMode: 'survival' },
      health: 20,
      registry: mcData,
      usingHeldItem: true,
      inventory: {
        slots: Object.assign(Array(46).fill(null), { 36: { name: 'water_bucket', count: 1, slot: 36 } }),
        selectedItem: null,
      },
      entity: {
        position: v3(0.5, 82, 0.5),
        velocity: v3(0, -0.7, 0),
        isInWater: false, isInLava: false, isInWeb: false,
        onGround: false, eyeHeight: 1.62, elytraFlying: false, effects: {},
      },
      getControlState: () => false,
      clearControlStates: () => {},
      deactivateItem: () => { deactivated++; sess.bot.usingHeldItem = false; sess.shieldRaised = false; },
    },
  };
  const drv = {
    epoch: 1,
    halted: false,
    autonomy: { fallWaterReflex: true },
    stopLatch: { halted: false },
    controls: { signal: { aborted: false } },
    pending: new Set(),
    ledger: {
      seq: 1,
      inventoryStateStale: false,
      slots: new Map([[36, { name: 'water_bucket', count: 1, slot: 36, seq: 1 }]]),
      item: (s) => (s === 36 ? { name: 'water_bucket', count: 1, slot: 36, seq: 1 } : null),
    },
    telemetryData: { serverTpsSamples: [20], tickDeltas: [50, 50, 50, 50, 50] },
    isUltrawarm: () => false,
    worldSnapshot: () => ({ readCell: () => ({ state: 'known' }) }),
    rawBlock: dryWorld,
    tryAcquireFallWaterLease: () => {
      leaseCount++;
      const ac = new AbortController();
      return { signal: ac.signal, guard: () => true, release: () => { leaseReleased++; } };
    },
    session: sess,
  };
  const fw = new MineflayerFallWater(drv, sess);
  // Tick 1: falling dangerously with shieldRaised & no lease -> releases shield AND acquires lease early even though water_bucket is already held
  const rep1 = fw.tick(1000);
  assert.ok(deactivated >= 1, 'must drop shieldRaised when no lease holds it');
  assert.equal(sess.shieldRaised, false);
  assert.equal(leaseCount, 1, 'held===true fall must acquire FallWaterLease proactively');
  assert.ok(fw.lease, 'lease must remain held while falling toward ground');
  assert.equal(rep1.pending, true);

  // Bot lands safely on a ledge at y=75 -> lease must release cleanly
  sess.bot.entity.position = v3(0.5, 75, 0.5);
  sess.bot.entity.velocity = v3(0, 0, 0);
  sess.bot.entity.onGround = true;
  drv.rawBlock = (p) => (p.y <= 74 ? { name: 'end_stone', shapes: FULL_SHAPE, properties: {} } : { name: 'air', shapes: [], properties: {} });
  const rep2 = fw.tick(1050);
  assert.equal(rep2.pending, false);
  assert.equal(fw.lease, null);
  assert.equal(leaseReleased, 1);
});

test('Track D5: setAutonomyPolicy omits fallWaterReflex without resetting it; undefined policy does not preempt; world-cell unknown fences cell without permanent BODY_DIRTY', () => {
  const fakeDrv = Object.assign(new EventEmitter(), {
    policy: null,
    setAutonomyPolicy(p) { this.policy = p; },
  });
  const adapter = new MineflayerAdapter({ createDriver: () => fakeDrv });
  adapter.setAutonomyPolicy({ autoDefend: true, fallWaterReflex: true });
  assert.equal(adapter.fallWaterReflex, true);
  // Partial update omitting fallWaterReflex must preserve true
  adapter.setAutonomyPolicy({ autoDefend: false });
  assert.equal(adapter.fallWaterReflex, true, 'omitting fallWaterReflex must not reset it to false');
  // Explicit non-boolean still coerces to false
  adapter.setAutonomyPolicy({ fallWaterReflex: 1 });
  assert.equal(adapter.fallWaterReflex, false);

  // World-cell leftoverCell unknown fences verifier.uncertainCells without permanent BODY_DIRTY,
  // whereas non-cell inventory uncertainty (bucket_swap_unconfirmed) still marks BODY_DIRTY.
  const fb = new FakeBodyAdapter({ position: pt(0.5, 80, 0.5) });
  fb.connect('local', 1);
  const stop = new StopLatch();
  const slot = new ActionArbiter(fb);
  fb.setAutonomyPolicy({ fallWaterReflex: true });
  fb.bindFallWaterArbiter(slot, stop);

  const l1 = fb.tryAcquireFallWaterLease({ epoch: 1, stopGeneration: 0 });
  assert.ok(l1);
  l1.release({
    action: 'incomplete',
    survived: true,
    pourConfirmed: true,
    cleanupConfirmed: false,
    leftoverCell: { x: 2, y: 64, z: 3, epoch: 1, dimension: 'overworld' },
    effects: 'unknown',
    reason: 'cleanup_veto',
  });
  assert.equal(slot.dirty, false, 'world-cell leftoverCell unknown should fence cell instead of BODY_DIRTY');
  assert.equal(fb.verifier.uncertainCells.has('2,64,3'), true, 'leftoverCell must be added to verifier.uncertainCells');

  const l2 = fb.tryAcquireFallWaterLease({ epoch: 1, stopGeneration: 0 });
  assert.ok(l2);
  l2.release({
    action: 'incomplete',
    survived: true,
    pourConfirmed: false,
    cleanupConfirmed: false,
    leftoverCell: { x: 2, y: 64, z: 3, epoch: 1, dimension: 'overworld' },
    effects: 'unknown',
    reason: 'pour_ack_timeout',
  });
  assert.equal(slot.dirty, true, 'pour_ack_timeout with unconfirmed bucket inventory must still mark BODY_DIRTY');
});

test('Review Regression MF1.3: FallWaterReflex pour_not_sent and prepare_timeout reset to idle so mid-air re-arm still works', () => {
  const flatGround = (p) => {
    const y = Math.floor(p.y);
    return y <= 63
      ? { loaded: true, name: 'stone', isAir: false, isSolid: true, shapes: FULL_SHAPE }
      : { loaded: true, name: 'air', isAir: true, isSolid: false, shapes: [] };
  };
  const fw = new FallWaterReflex();
  const baseFrame = {
    epoch: 1,
    dimension: 'overworld',
    owner: 'fall-water',
    enabled: true,
    allowed: true,
    ultrawarm: false,
    health: 20,
    onGround: false,
    position: pt(0.5, 76, 0.5),
    velocity: pt(0, -0.7, 0),
    heldSlot: 36,
    heldName: 'water_bucket',
    bucketSlot: 36,
    now: 1000,
    timing: fullTiming(1000),
  };
  let useCalls = 0;
  const io = {
    blockAt: flatGround,
    canWrite: () => true,
    prepare: () => 'sent',
    use: () => {
      useCalls++;
      return useCalls === 1 ? 'notSent' : 'sent';
    },
  };
  // Arm & let prepare_timeout expire mid-air -> phase resets to idle (NOT locked in done).
  fw.tick({ ...baseFrame, heldName: 'stone', now: 1000, timing: fullTiming(1000) }, io);
  assert.equal(fw.phase, 'prepared');
  const timedOut = fw.tick({ ...baseFrame, heldName: 'stone', now: 8000, timing: fullTiming(8000) }, io);
  assert.equal(timedOut.reason, 'prepare_timeout');
  assert.equal(fw.phase, 'idle', 'prepare_timeout must reset to idle so prolonged falls can re-arm');

  // Re-arm close to ground with first pour returning notSent -> resets to idle instead of done, next tick pours!
  const nearGround = {
    ...baseFrame,
    position: pt(0.5, 65.5, 0.5),
    velocity: pt(0, -0.78, 0),
    now: 8050,
    timing: fullTiming(8050),
  };
  const r1 = fw.tick(nearGround, io);
  if (r1.reason === 'pour_not_sent') {
    assert.equal(fw.phase, 'idle', 'pour_not_sent must reset to idle so next mid-air tick can retry pour');
    const r2 = fw.tick({ ...nearGround, position: pt(0.5, 64.9, 0.5), now: 8100, timing: fullTiming(8100) }, io);
    assert.equal(r2.action, 'pour');
  } else {
    assert.notEqual(fw.phase, 'done');
  }
});
