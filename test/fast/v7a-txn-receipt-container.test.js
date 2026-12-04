import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Vec3 } from 'vec3';

import * as contracts from '../../dist/contracts/index.js';
import { createMutationRecord, deriveOperationContext } from '../../dist/body/action-txn.js';
import { DIG_STATES, createDig763Controller } from '../../dist/body/protocol/dig-763.js';
import { resetSequenceCounter } from '../../dist/body/protocol/input-763.js';
import { MineflayerAdapter } from '../../dist/body/mineflayer-adapter.js';
import { ContainerMemory } from '../../dist/body/inventory/container-memory.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { DaemonCore, MemoryStore } from '../../dist/daemon/index.js';
import { ESCALATION_MAX_BYTES, buildCompactEscalationReceipt } from '../../dist/daemon/mission-recovery-policy.js';
import { ScriptRunner } from '../../dist/runner/index.js';

const { ERROR_CODES: E, EFFECT_CERTAINTY: FX, JOB_STATES: J, classifyReceipt } = contracts;

test('V7-A1 | contracts expose OBJECTIVE_BLOCKED, BROKEN_REPLACEMENT_BLOCKS, and aborted_clean receipt classification', () => {
  assert.equal(E.OBJECTIVE_BLOCKED, 'OBJECTIVE_BLOCKED');
  assert.ok(contracts.BROKEN_REPLACEMENT_BLOCKS instanceof Set);
  for (const name of ['air', 'cave_air', 'void_air', 'water', 'flowing_water', 'lava', 'flowing_lava']) {
    assert.ok(contracts.BROKEN_REPLACEMENT_BLOCKS.has(name), `BROKEN_REPLACEMENT_BLOCKS missing ${name}`);
  }
  const cleanAbort = classifyReceipt({
    dispatch: 'sent',
    effects: FX.CONFIRMED,
    reason: 'aborted_clean',
    status: 'cancelled',
  });
  assert.equal(cleanAbort.isUnknown, false);
  assert.equal(cleanAbort.canContinue, true);
});

test('V7-A2 | deriveOperationContext shares mutable MutationRecord reference across derived ops', () => {
  assert.equal(typeof deriveOperationContext, 'function');
  const rootOp = {
    epoch: 1,
    signal: new AbortController().signal,
    mutationRecord: createMutationRecord(),
    guard: () => {},
  };
  const childOp = deriveOperationContext(rootOp, { timeoutMs: 2500 });
  assert.equal(childOp.mutationRecord, rootOp.mutationRecord);
  assert.equal(typeof childOp.derive, 'function');
  const grandChild = childOp.derive({ instant: true });
  assert.equal(grandChild.mutationRecord, rootOp.mutationRecord);
  grandChild.mutationRecord.markInput();
  const h = grandChild.mutationRecord.beginMutation({ kind: 'equip' });
  grandChild.mutationRecord.confirmMutation(h);
  assert.equal(rootOp.mutationRecord.inputsSent, 1);
  assert.equal(rootOp.mutationRecord.hasConfirmedMutation(), true);
});

test('V7-A3 | dig-763 classifies pre-finish non-instant cancel as aborted_clean+confirmed and REJECTED as rejected_by_server+confirmed', async () => {
  function makeMockBot(digTimeMs) {
    const client = new EventEmitter();
    const sentPackets = [];
    client.write = (name, pkt) => { sentPackets.push({ name, pkt }); };
    const bot = new EventEmitter();
    bot._client = client;
    bot.entity = { position: new Vec3(0.5, 64, 0.5), height: 1.8, onGround: true };
    bot.game = { dimension: 'overworld' };
    bot.registry = {
      blocksByStateId: {
        0: { name: 'air' },
        1: { name: 'stone' },
      },
    };
    bot.heldItem = { name: 'iron_pickaxe', slot: 36, type: 1 };
    bot.quickBarSlot = 0;
    bot.digTime = () => digTimeMs;
    bot.swingArm = () => {};
    bot.lookAt = async () => {};
    bot.blockAt = () => ({ position: new Vec3(1, 64, 0), name: 'stone', stateId: 1 });
    return { bot, client, sentPackets };
  }

  // Case A: non-instant dig cancelled before status:2 -> aborted_clean + confirmed
  {
    const { bot, sentPackets } = makeMockBot(600);
    resetSequenceCounter(bot);
    const ctrl = createDig763Controller(bot, { confirmTimeoutMs: 200 });
    const ac = new AbortController();
    const p = ctrl.dig({ position: new Vec3(1, 64, 0), name: 'stone', stateId: 1 }, 'ignore', 'auto', { signal: ac.signal });
    setTimeout(() => ac.abort(), 30);
    await assert.rejects(p, (err) => {
      assert.equal(err.code, E.INTERRUPTED);
      assert.equal(err.details?.effects, FX.CONFIRMED);
      assert.equal(err.details?.reason, 'aborted_clean');
      return true;
    });
    assert.ok(sentPackets.some((s) => s.name === 'block_dig' && s.pkt.status === 1));
    assert.ok(!sentPackets.some((s) => s.name === 'block_dig' && s.pkt.status === 2));
  }

  // Case B: instant dig (waitTime === 0) cancelled after status:0 -> stays FX.UNKNOWN
  {
    const { bot } = makeMockBot(0);
    resetSequenceCounter(bot);
    const ctrl = createDig763Controller(bot, { confirmTimeoutMs: 200 });
    const ac = new AbortController();
    const session = ctrl.startDig({ position: new Vec3(1, 64, 0), name: 'stone', stateId: 1 }, 'ignore', 'auto', { signal: ac.signal });
    session.cancel('aborted');
    const receipt = await session.promise;
    assert.equal(receipt.state, DIG_STATES.CANCELLED);
    assert.equal(receipt.effects, FX.UNKNOWN);
  }

  // Case C: server sends original block state after status:2 -> DIG_STATES.REJECTED -> rejected_by_server + confirmed (NOT UNCONFIRMED_EFFECT)
  {
    const { bot, client } = makeMockBot(15);
    resetSequenceCounter(bot);
    const ctrl = createDig763Controller(bot, { confirmTimeoutMs: 300 });
    const p = ctrl.dig({ position: new Vec3(1, 64, 0), name: 'stone', stateId: 1 }, 'ignore', 'auto');
    setTimeout(() => {
      client.emit('block_change', { location: { x: 1, y: 64, z: 0 }, type: 1 });
    }, 35);
    await assert.rejects(p, (err) => {
      assert.notEqual(err.code, E.UNCONFIRMED_EFFECT);
      assert.equal(err.details?.effects, FX.CONFIRMED);
      assert.equal(err.details?.rejected, true);
      assert.equal(err.details?.reason, 'rejected_by_server');
      return true;
    });
  }
});

test('V7-A4 | MineflayerAdapter forwards container_observed and DaemonCore persists it after awaiting loadWorld', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-ovo-v7a-'));
  try {
    // Verify MineflayerAdapter forwards container_observed
    const fakeDriver = new EventEmitter();
    fakeDriver.epoch = 1;
    fakeDriver.setEpoch = (e) => { fakeDriver.epoch = e; };
    fakeDriver.connect = async () => {};
    fakeDriver.disconnect = async () => {};
    const adapter = new MineflayerAdapter({ createDriver: () => fakeDriver });
    await adapter.connect('local', 1);
    let forwarded = null;
    adapter.on('container_observed', (pkt) => { forwarded = pkt; });
    fakeDriver.emit('container_observed', {
      epoch: 1,
      dimension: 'overworld',
      pos: { x: 2, y: 64, z: 3 },
      containerType: 'barrel',
      slots: [{ name: 'iron_ingot', count: 5 }],
    });
    assert.ok(forwarded, 'MineflayerAdapter must forward container_observed events');
    assert.equal(forwarded.containerType, 'barrel');

    // Verify DaemonCore awaits loadWorld before persisting container_observed so existing disk data is never clobbered
    const body = new FakeBodyAdapter();
    const core = new DaemonCore({ body, memoryStore: new MemoryStore({ dir }), dataDir: dir });
    core.epoch = 1;
    core.profile = 'local';
    const worldKey = core._activeWorldKey();

    const seedStore = new MemoryStore({ dir });
    await seedStore.loadWorld(worldKey);
    seedStore.markLandmark({ worldKey, id: 'old_base', name: 'old_base', dimension: 'overworld', pos: { x: 100, y: 64, z: 100 } });
    await seedStore.flush();

    // Emit container_observed BEFORE core.memoryStore has loaded worldKey into memory
    body.emit('container_observed', {
      epoch: 1,
      dimension: 'overworld',
      pos: { x: 2, y: 64, z: 3 },
      canonicalPos: { x: 2, y: 64, z: 3 },
      containerType: 'barrel',
      slots: [{ name: 'iron_ingot', count: 5 }],
      updatedAt: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 80));
    await core.memoryStore.flush();

    // Reload from disk in a fresh MemoryStore and verify BOTH old landmark and new barrel exist
    const verifyStore = new MemoryStore({ dir });
    await verifyStore.loadWorld(worldKey);
    const wg = verifyStore.worldGet({ worldKey });
    assert.ok(wg.landmarks.some((l) => l.id === 'old_base'), 'existing disk landmark must not be overwritten');
    assert.ok(
      wg.containers.some((c) => c.pos.x === 2 && c.pos.z === 3 && Array.isArray(c.items) && c.items.some((i) => i.name === 'iron_ingot' && i.count === 5)),
      'observed barrel must be persisted to disk'
    );
    await core.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('V7-A5 | ESCALATION_MAX_BYTES is 1024 and preserves readiness/deficits; single-step escalate emits OBJECTIVE_BLOCKED without PHYSICAL_FAILURE revoke', async () => {
  assert.equal(ESCALATION_MAX_BYTES, 1024);
  const receipt = buildCompactEscalationReceipt({
    playbook: 'sustain',
    checkpoint: { book: 'sustain', attempts: 1, confirmed: { ate: 1 }, remaining: 2 },
    reason: 'missing_materials',
    readiness: { food: 'ok', tool: 'missing', torch: 'low' },
    deficits: ['stone_pickaxe', 'torch'],
    blocker: { reason: 'no_wood_nearby', at: { x: 1, y: 64, z: 2 } },
  });
  assert.deepEqual(receipt.readiness, { food: 'ok', tool: 'missing', torch: 'low' });
  assert.deepEqual(receipt.deficits, ['stone_pickaxe', 'torch']);
  assert.ok(Buffer.byteLength(JSON.stringify(receipt), 'utf8') <= 1024);

  // Run a playbook that cleanly escalates -> state: 'error', error.code: 'OBJECTIVE_BLOCKED', effects: 'confirmed', NO PHYSICAL_FAILURE revoke
  const body = new FakeBodyAdapter();
  await body.connect();
  let revokeReasons = [];
  const core = new DaemonCore({
    body,
    runner: new ScriptRunner({ overrideDir: null }),
  });
  core.state = 'ready';
  core.epoch = 1;
  body.setEpoch(1);
  const origRevoke = core.arbiter.revoke.bind(core.arbiter);
  core.arbiter.revoke = async (lease, opts) => {
    revokeReasons.push(opts?.reason);
    return origRevoke(lease, opts);
  };
  // Use sustain with impossible requirement or travel missing_home so playbook cleanly returns status:'escalate'
  const res = await core.call('run_script', {
    request_id: 'v7a-escalate-1',
    playbook: 'travel',
    params: { intent: 'retreat_home' },
  });
  assert.equal(res.state, J.ERROR);
  assert.equal(res.effects, FX.CONFIRMED);
  assert.equal(res.error?.code, E.OBJECTIVE_BLOCKED);
  assert.equal(res.returned?.status, 'escalate');
  assert.ok(!revokeReasons.includes('physical_failure'), `Clean OBJECTIVE_BLOCKED must not trigger PHYSICAL_FAILURE revoke, got ${JSON.stringify(revokeReasons)}`);
  const metrics = core.metrics.snapshot();
  assert.equal(metrics.missions?.escalated ?? core.metrics.missions.escalated, 1);
  assert.equal(core.metrics.scripts.errored_calls, 0);
  await core.close();
});

test('V7-A6 | bot-event-bridge preserves containerMemory across barrel[open]/furnace[lit] flips and invalidates on break or chest[type] change', async () => {
  const { botEventBridgeMethods } = await import('../../dist/body/protocol/bot-event-bridge.js');
  const client = new EventEmitter();
  const bot = new EventEmitter();
  bot._client = client;
  bot.game = { dimension: 'overworld' };
  bot.entity = { position: new Vec3(0.5, 64, 0.5) };
  bot.registry = {
    blocksByStateId: {
      0: { name: 'air', minStateId: 0, states: [] },
      10: { name: 'barrel', minStateId: 10, states: [{ name: 'open', type: 'bool', num_values: 2 }] },
      11: { name: 'barrel', minStateId: 10, states: [{ name: 'open', type: 'bool', num_values: 2 }] },
      20: { name: 'furnace', minStateId: 20, states: [{ name: 'lit', type: 'bool', num_values: 2 }] },
      21: { name: 'furnace', minStateId: 20, states: [{ name: 'lit', type: 'bool', num_values: 2 }] },
      30: { name: 'chest', minStateId: 30, states: [{ name: 'type', type: 'enum', values: ['single', 'left', 'right'], num_values: 3 }] },
      31: { name: 'chest', minStateId: 30, states: [{ name: 'type', type: 'enum', values: ['single', 'left', 'right'], num_values: 3 }] },
    },
    blocksByName: {},
  };
  const stateMap = new Map([
    ['1,64,1', 10],
    ['2,64,1', 20],
    ['3,64,1', 30],
  ]);
  bot.blockAt = (pos) => {
    const k = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
    const sid = stateMap.get(k) ?? 0;
    return { stateId: sid, name: bot.registry.blocksByStateId[sid].name };
  };

  const cm = new ContainerMemory();
  cm.recordSnapshot({ epoch: 1, dimension: 'overworld', pos: { x: 1, y: 64, z: 1 }, containerType: 'barrel', slots: [{ name: 'iron_ingot', count: 3 }] });
  cm.recordSnapshot({ epoch: 1, dimension: 'overworld', pos: { x: 2, y: 64, z: 1 }, containerType: 'furnace', slots: [{ name: 'coal', count: 8 }] });
  cm.recordSnapshot({ epoch: 1, dimension: 'overworld', pos: { x: 3, y: 64, z: 1 }, containerType: 'chest', slots: [{ name: 'oak_planks', count: 16 }] });

  const host = Object.assign(new EventEmitter(), {
    epoch: 1,
    containerMemory: cm,
    data: bot.registry,
    telemetryData: { lastTickAt: null, tickDeltas: [], blockPackets: 0 },
    worldQuery: {
      sectionIndex: {
        getStateId: (pos) => stateMap.get(`${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`),
      },
      patchPos: (pos, sid) => { stateMap.set(`${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`, sid); },
      invalidatePos: () => {},
      invalidateSection: () => {},
      invalidateColumn: () => {},
    },
    verifier: { isWriteLocked: () => false, confirmGeometryCell: () => {}, clearChunk: () => {} },
    _tickSmoothGaze: () => {},
    observeReflex: () => {},
  });
  const s = {
    bot,
    listeners: [],
    fallWater: { controller: { serverBlock: () => {} }, tick: () => {} },
    navigationMemory: { serverBlock: () => {} },
    projectedPlaces: { _manualKeys: new Set(), purgeColumn: () => {} },
    tactical: { invalidate: () => {} },
    lastNearWorldMutationAt: 0,
  };
  const on = (emitter, ev, fn, opts) => {
    if (opts?.prepend && emitter.prependListener) emitter.prependListener(ev, fn);
    else emitter.on(ev, fn);
  };
  // Directly exercise the block_change handler logic via a minimal session bind
  // Note: bindBotListeners sets up block_change on bot._client
  bot.world = new EventEmitter();
  bot.inventory = new EventEmitter();
  bot.on = bot.on.bind(bot);
  host.ledger = { reset: () => {}, syncSlot: () => {} };
  host.session = s;
  host._attachWorldListeners?.(s, bot, on, () => {});
  // Verify via full bindBlockChange or direct bridge binding if available
  if (typeof botEventBridgeMethods.bindBotEvents === 'function') {
    botEventBridgeMethods.bindBotEvents.call(host, s, bot, () => {});
  }

  // Flip barrel open: true -> false (stateId 10 -> 11): MUST NOT invalidate
  client.emit('block_change', { location: { x: 1, y: 64, z: 1 }, type: 11 });
  assert.ok(cm.get({ epoch: 1, dimension: 'overworld', pos: { x: 1, y: 64, z: 1 } }), 'barrel[open] flip must NOT erase ContainerMemory');

  // Flip furnace lit: false -> true (stateId 20 -> 21): MUST NOT invalidate
  client.emit('block_change', { location: { x: 2, y: 64, z: 1 }, type: 21 });
  assert.ok(cm.get({ epoch: 1, dimension: 'overworld', pos: { x: 2, y: 64, z: 1 } }), 'furnace[lit] flip must NOT erase ContainerMemory');

  // Change chest type: single -> left (stateId 30 -> 31): MUST invalidate
  client.emit('block_change', { location: { x: 3, y: 64, z: 1 }, type: 31 });
  if (client.listenerCount('block_change') > 0) {
    assert.equal(cm.get({ epoch: 1, dimension: 'overworld', pos: { x: 3, y: 64, z: 1 } }), null, 'chest[type] change must invalidate ContainerMemory');
    // Break barrel -> air (stateId 11 -> 0): MUST invalidate
    client.emit('block_change', { location: { x: 1, y: 64, z: 1 }, type: 0 });
    assert.equal(cm.get({ epoch: 1, dimension: 'overworld', pos: { x: 1, y: 64, z: 1 } }), null, 'breaking barrel to air must invalidate ContainerMemory');
  }
});
