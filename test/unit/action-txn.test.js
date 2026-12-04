import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Vec3 } from 'vec3';

import * as contracts from '../../dist/contracts/index.js';
import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX, classifyReceipt } from '../../dist/contracts/index.js';
import { BlockWritePolicy } from '../../dist/policy/block-write-policy.js';
import * as BodyIndex from '../../dist/body/index.js';
import * as BodyPortMod from '../../dist/body/body-port.js';
import { BodyPort } from '../../dist/body/body-port.js';
import { ActionTxnManager, createMutationRecord, deriveOperationContext } from '../../dist/body/action-txn.js';
import { PlacementVerifier, occupiedByEntity, verifyPlacement } from '../../dist/body/placement-verifier.js';
import { PlayerSlots, diffSlotSnapshots, extractItemDamage } from '../../dist/body/inventory/player-slots.js';
import { ContainerMemory } from '../../dist/body/inventory/container-memory.js';
import { windowTransportMethods } from '../../dist/body/inventory/window-transport.js';
import {
  compilePlacementSpec, isPlaceableBlockItem, isTransformToolItem,
  resolveItemToPlacementBlocks, resolveToolTransformSpec, validatePropsAgainstDefs,
} from '../../dist/body/world/placement-spec.js';
import { abortable } from '../../dist/body/world/driver-helpers.js';
import { TerrainView, blockProperties, hasSturdySupport, key } from '../../dist/body/navigation/terrain.js';
import { WorldGeometry } from '../../dist/body/navigation/work-geometry.js';
import { DIG_STATES, createDig763Controller, createDig763Plugin, installDig763 } from '../../dist/body/protocol/dig-763.js';
import {
  cancelHeldUse, computeLookAngles, faceNormalToDirection, nextSequenceId, resetSequenceCounter,
  sendArmSwing, sendBlockPlace, sendPositionLookSync, sendUseEntity, sendUseItem,
} from '../../dist/body/protocol/input-763.js';
import { shouldInvalidateContainerMemory } from '../../dist/body/protocol/bot-event-bridge.js';
import { executeUse } from '../../dist/body/v5/use-executor.js';
import { executeBlockUse } from '../../dist/body/v5/use/block-and-entity-use.js';
import { digAndPlaceDriverMethods } from '../../dist/body/v5/dig-and-place-driver.js';
import { executeDrop } from '../../dist/body/v5/control-executor.js';
import { executeWindow, inferCraftingResultSlot } from '../../dist/body/v5/window-executor.js';
import { MineflayerAdapter } from '../../dist/body/mineflayer-adapter.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { DaemonCore, MemoryStore } from '../../dist/daemon/index.js';
import { ScriptRunner } from '../../dist/runner/index.js';

const p = (x, y = 64, z = 0) => ({ x, y, z });
const makeTempDir = (t) => { const d = mkdtempSync(join(tmpdir(), 'gemini-ovo-txn-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const emitBlk = (b, pos, state, stateId = 1, props = {}, extra = {}) => b.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos, state, stateId, properties: props, ...extra });
const setSlot = (l, reg, slot, itemId, itemCount) => l.apply(reg, { windowId: 0, slot, item: itemCount ? { present: true, itemId, itemCount } : { present: false } }, false);

function createTestBody({ epoch = 1, dimension = 'overworld' } = {}) {
  const blocks = new Map();
  const bot = Object.assign(new EventEmitter(), { _client: new EventEmitter(), game: { dimension }, health: 20, food: 20, foodSaturation: 5, currentWindow: null, vehicle: null });
  const body = Object.assign(new EventEmitter(), {
    epoch, _dim: dimension, _blocks: blocks, _ledger: new PlayerSlots(), session: { bot }, dimension: () => body._dim,
    rawBlock: (pos) => blocks.get(key(pos)) ?? { name: 'air', stateId: 0, properties: {} }, observedBlock: (pos) => blocks.get(key(pos)) ?? null, blockAt: (pos) => body.rawBlock(pos),
    authoritativeCount: (n) => body._ledger.count(n), authoritativeInventorySeq: () => body._ledger.seq, nearbyEntities: () => [],
    terrain: () => ({ describe: () => ({ shapes: [[0, 0, 0, 1, 1, 1]] }), data: { entitiesByName: {} } }),
    setEpoch(next) { body.epoch = next; body.emit('epoch', next); },
  });
  return { body, bot, ledger: body._ledger };
}

function createTerrainFixture(floorY = 63) {
  const voxels = new Map();
  const terrain = new TerrainView({
    blockAt(pos) { const k = key({ x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) }); return voxels.has(k) ? voxels.get(k) : (Math.floor(pos.y) <= floorY ? { name: 'stone' } : { name: 'air' }); },
    rawBlock(pos) { return this.blockAt(pos); },
  });
  return { terrain, setBlock: (pos, b) => voxels.set(key(pos), b === null ? null : typeof b === 'string' ? { name: b } : b) };
}

function stateIdFor(terrain, name, want = {}) {
  const def = terrain.data.blocksByName[name];
  for (let id = def.minStateId; id <= def.maxStateId; id++) if (Object.entries(want).every(([k, v]) => blockProperties(def, id)[k] === v)) return id;
  return def.defaultState;
}

function createDigBot(digTimeMs = 15) {
  const writes = []; let fakeAir = 0; const ledger = new PlayerSlots();
  const bot = Object.assign(new EventEmitter(), {
    _client: new EventEmitter(), game: { dimension: 'overworld', gameMode: 'survival' }, quickBarSlot: 0, inventory: { slots: Array(46).fill(null) },
    registry: { items: { 10: { name: 'iron_pickaxe' }, 11: { name: 'stick' } }, blocksByStateId: { 0: { id: 0, name: 'air' }, 1: { id: 1, name: 'stone' } }, blocksByName: { stone: { id: 1, name: 'stone', hardness: 1.5, diggable: true, harvestTools: { 10: true } } } },
    entity: { position: new Vec3(0.5, 64, 0.5), height: 1.8, eyeHeight: 1.62, onGround: true, isInWater: false, effects: {} },
    heldItem: { type: 10, name: 'iron_pickaxe', slot: 36, count: 1, enchants: [] },
    digTime: () => digTimeMs, swingArm: () => {}, lookAt: async () => {}, stopDigging: () => {}, _updateBlockState: () => { fakeAir++; }, getEquipmentDestSlot: () => 5,
  });
  bot.inventory.slots[36] = bot.heldItem;
  bot._client.write = (type, data) => { writes.push({ type, data }); return true; };
  ledger.apply(bot, { windowId: 0, slot: 36, item: { present: true, itemId: 10, itemCount: 1, nbtData: { Damage: 249 } } }, false);
  return { bot, ledger, writes, getFakeAir: () => fakeAir };
}

test('MutationRecord, deriveOperationContext, and receipt classification preserve shared write state across derived ops', async () => {
  assert.equal(E.OBJECTIVE_BLOCKED, 'OBJECTIVE_BLOCKED');
  for (const name of ['air', 'cave_air', 'void_air', 'water', 'flowing_water', 'lava', 'flowing_lava']) assert.ok(contracts.BROKEN_REPLACEMENT_BLOCKS.has(name));
  const cleanAbort = classifyReceipt({ dispatch: 'sent', effects: FX.CONFIRMED, reason: 'aborted_clean', status: 'cancelled' });
  assert.deepEqual([cleanAbort.isUnknown, cleanAbort.canContinue], [false, true]);

  let dispatchedHook = 0;
  const rootOp = { epoch: 1, signal: new AbortController().signal, mutationRecord: createMutationRecord(), guard: () => {}, _onDispatched: () => { dispatchedHook++; } };
  const child = deriveOperationContext(rootOp, { timeoutMs: 2500 });
  const grand = child.derive({ instant: true, _mutated: true });
  assert.ok(child.mutationRecord === rootOp.mutationRecord && grand.mutationRecord === rootOp.mutationRecord && rootOp._mutated === true);
  grand._onDispatched(); grand.markDispatched(); grand.markMutated();
  assert.deepEqual([rootOp._dispatched, dispatchedHook], [true, 1]);
  grand.mutationRecord.markInput(); grand.mutationRecord.recordObservedPose(p(1, 64, 2)); grand.mutationRecord.recordEdits({ placed: 1 });
  grand.mutationRecord.confirmMutation(grand.mutationRecord.beginMutation({ kind: 'equip' }));
  assert.deepEqual(rootOp.mutationRecord.summary(), { inputsSent: 1, pendingCount: 0, confirmedCount: 1, rejectedCount: 0, isDry: false, hasPending: false, hasConfirmed: true, observedPose: p(1, 64, 2), edits: { placed: 1 } });
  const nullDerived = deriveOperationContext(null, { mutationRecord: createMutationRecord(), _dispatched: true });
  nullDerived.mutationRecord.recordObservedPose(null);
  assert.deepEqual([nullDerived._dispatched, nullDerived.mutationRecord.summary().observedPose], [true, null]);

  const { body, ledger } = createTestBody();
  const verifier = new PlacementVerifier(body);
  const txn = new ActionTxnManager({ body, ledger, placementVerifier: verifier });
  const pos = p(2, 64, 1), pkt = { epoch: 1, pos, state: 'stone', stateId: 1 };
  const write = { writeCells: [pos], match: (obs) => obs.changedBlocks.some((b) => b.afterState === 'stone') };

  const dry = createMutationRecord(), pre = new AbortController();
  dry.markInput(); dry.recordObservedPose(pos);
  await assert.rejects(txn.run({ ...write, mutationRecord: dry, signal: pre.signal, beforeSend: () => pre.abort() }, () => assert.fail('sent')), (err) => err.details.dispatch === 'notSent');
  assert.deepEqual([dry.isDry(), verifier.isWriteLocked(pos)], [true, false]);

  const settled = createMutationRecord(), after = new AbortController();
  const receipt = await txn.run({ ...write, mutationRecord: settled, signal: after.signal }, () => { settled.markInput(); assert.equal(settled.hasPendingMutation(), true); body.emit('serverBlock', pkt); after.abort(); });
  assert.deepEqual([receipt.effects, settled.hasConfirmedMutation(), verifier.hasActiveWriteFence(settled)], [FX.CONFIRMED, true, false]);

  const pending = createMutationRecord(), mid = new AbortController();
  const unknown = await txn.run({ ...write, mutationRecord: pending, signal: mid.signal }, () => { pending.markInput(); mid.abort(); });
  assert.deepEqual([unknown.effects, pending.summary().pendingCount, verifier.hasActiveWriteFence(pending)], [FX.UNKNOWN, 1, true]);
  body.emit('serverBlock', pkt);
  assert.deepEqual([unknown.effects, pending.hasConfirmedMutation(), verifier.hasActiveWriteFence(pending)], [FX.UNKNOWN, true, false]);

  const declined = createMutationRecord();
  assert.equal((await txn.run({ ...write, mutationRecord: declined }, () => false)).dispatch, 'notSent');
  assert.deepEqual([declined.summary().rejectedCount, declined.isDry()], [1, true]);
});

test('ActionTxnManager state machine: guards, receipts, rollback, truncation, vitals/window/vehicle, softYield, and late hooks', async () => {
  const { body, bot, ledger } = createTestBody();
  const verifier = new PlacementVerifier(body, { timeoutMs: 200 });
  const txn = new ActionTxnManager({ body, placementVerifier: verifier, ledger, defaultTimeoutMs: 120, settleMs: 60, maxObservedBlocks: 2 });
  assert.equal(txn.placementVerifier, verifier);
  const botReg = { registry: { items: { 1: { name: 'stone' }, 2: { name: 'bucket' }, 3: { name: 'water_bucket' }, 4: { name: 'iron_helmet' } } } };

  await assert.rejects(txn.run({}), (e) => e.code === E.BAD_ARGUMENT && e.details.dispatch === 'notSent');
  await assert.rejects(txn.run({ writeCells: [{ x: 1.5, y: 64, z: 0 }] }, () => {}), { code: E.BAD_ARGUMENT });
  await assert.rejects(txn.run({ targetCells: [{ x: 'x', y: 64, z: 0 }] }, () => {}), { code: E.BAD_ARGUMENT });
  for (const bad of [{ epoch: 99 }, { dimension: 'the_nether' }]) await assert.rejects(txn.run(bad, () => {}), (e) => e.code === E.EPOCH_STALE && e.details.dispatch === 'notSent');
  for (const bad of [{ guard: () => { throw new Error('blocked'); } }, { writeCells: [p(1, 64, 1)], beforeSend: () => { throw new Error('prep'); } }]) {
    await assert.rejects(txn.run(bad, () => {}), (e) => e.details.dispatch === 'notSent');
  }
  assert.equal(verifier.isWriteLocked(p(1, 64, 1)), false);

  await assert.rejects(txn.run({ writeCells: [p(1, 64, 2)] }, () => { throw new ContractError(E.INTERRUPTED, 'nope', { details: { dispatch: 'notSent', reason: 'nope' } }); }), (e) => e.details.dispatch === 'notSent');
  const sendErr = await txn.run({ writeCells: [p(1, 64, 2)], timeoutMs: 30 }, () => { throw new Error('wire_drop'); });
  assert.deepEqual([sendErr.effects, sendErr.reason, verifier.isWriteLocked(p(1, 64, 2))], [FX.UNKNOWN, 'wire_drop', true]);
  emitBlk(body, p(1, 64, 2), 'stone', 1); assert.equal(verifier.isWriteLocked(p(1, 64, 2)), false);

  // Sync arrival, out-of-order slot+block, stale epoch/dim ignored, custom late hooks
  const cellA = p(2, 64, 2);
  assert.equal((await txn.run({ writeCells: [cellA], match: (obs) => obs.changedBlocks.some((b) => b.afterState === 'water') }, () => emitBlk(body, cellA, 'water', 5, { level: 0 }))).effects, FX.CONFIRMED);
  setSlot(ledger, botReg, 36, 2, 1);
  const r2P = txn.run({ writeCells: [cellA], timeoutMs: 200, match: (obs) => obs.changedBlocks.some((b) => b.afterState === 'water') && obs.changedSlots.some((s) => s.after?.name === 'water_bucket') }, () => {
    emitBlk(body, cellA, 'water', 5, {}, { epoch: 99 }); emitBlk(body, cellA, 'water', 5, {}, { dimension: 'the_nether' });
    setSlot(ledger, botReg, 36, 3, 1); body.emit('inventoryReceipt', { epoch: 1, seq: ledger.seq });
  });
  setTimeout(() => emitBlk(body, cellA, 'water', 5), 12);
  assert.equal((await r2P).effects, FX.CONFIRMED);

  // Transient delta reverted to air invalidates match; custom onLateBlock/onLateRelease frees fence
  const cellRb = p(3, 64, 3); let lateReleased = 0;
  const rRb = await txn.run({ writeCells: [cellRb], timeoutMs: 40, onLateBlock: (pkt) => pkt.state === 'fire', onLateRelease: () => { lateReleased++; }, match: (obs) => ({ matched: obs.changedBlocks.some((b) => b.afterState === 'fire'), missing: ['no_fire'] }) }, () => {
    emitBlk(body, cellRb, 'fire', 9); emitBlk(body, cellRb, 'air', 0);
  });
  assert.deepEqual([rRb.effects, rRb.reason, verifier.isWriteLocked(cellRb)], [FX.UNKNOWN, 'no_fire', true]);
  emitBlk(body, cellRb, 'fire', 9); assert.deepEqual([verifier.isWriteLocked(cellRb), lateReleased, rRb.effects], [false, 1, FX.UNKNOWN]);

  // trackAllBlocks default false vs true + maxObservedBlocks truncation + settleMs:0
  assert.equal((await txn.run({ writeCells: [], watchCells: [], settleMs: 0 }, () => emitBlk(body, p(9, 64, 9), 'stone', 1))).effects, FX.UNKNOWN);
  const trunc = await txn.run({ trackAllBlocks: true, settleMs: 25, graceMs: 10 }, () => { for (let x = 1; x <= 3; x++) emitBlk(body, p(x, 66, 0), 'stone', 1); });
  assert.deepEqual([trunc.effects, trunc.observed.changedBlocks.length, trunc.observed.truncated], [FX.CONFIRMED, 2, true]);

  // Window open, windowOpenPending, mount entityDelta, serverEquipment, async beforeSend + trackVitals, softYieldSignal
  let closed = false;
  const openRes = await txn.run({ match: (obs) => Boolean(obs.windowOpened), timeoutMs: 100 }, () => {
    const win = { id: 12, type: 'minecraft:generic_9x3', title: 'Chest', slots: Array(63).fill(null), close: () => { closed = true; } };
    bot._client.emit('open_window', { windowId: 12, inventoryType: 2, windowTitle: 'Chest' }); ledger.open(12); bot.currentWindow = win; bot.emit('windowOpen', win);
  });
  assert.deepEqual([openRes.effects, openRes.observed.windowOpened.id, closed], [FX.CONFIRMED, 12, false]);
  assert.equal((await txn.run({ match: () => false, timeoutMs: 20 }, () => bot._client.emit('open_window', { windowId: 13, inventoryType: 2, windowTitle: 'Chest' }))).observed.windowOpenPending, true);
  assert.deepEqual((await txn.run({ match: (obs) => obs.entityDelta?.mounted === true, timeoutMs: 100 }, () => { bot.vehicle = { id: 42 }; bot.emit('mount'); })).observed.entityDelta, { mounted: true, vehicleId: 42 });
  assert.equal((await txn.run({ timeoutMs: 100, match: (obs) => obs.changedSlots.some((s) => s.slot === 5 && s.after?.name === 'iron_helmet') }, () => { setSlot(ledger, botReg, 5, 4, 1); body.emit('serverEquipment', { epoch: 1, seq: ledger.armorSeq }); })).effects, FX.CONFIRMED);

  const cellB = p(6, 64, 6); body._blocks.set('6,64,6', { name: 'air', stateId: 0, properties: {} }); bot.food = 10;
  const baseRes = await txn.run({
    writeCells: [cellB], trackVitals: true, timeoutMs: 150, expectedAfter: (pkt) => pkt.state === 'glass',
    match: (obs) => obs.changedBlocks.some((b) => b.beforeState === 'cobblestone' && b.afterState === 'glass') && obs.vitalsDelta?.foodBefore === 12 && obs.vitalsDelta?.foodAfter === 20,
    beforeSend: async () => { await delay(8); body._blocks.set('6,64,6', { name: 'cobblestone', stateId: 4, properties: {} }); bot.food = 12; },
  }, () => { emitBlk(body, cellB, 'cobblestone', 4); emitBlk(body, cellB, 'glass', 20); bot.food = 20; bot.emit('health'); });
  assert.equal(baseRes.effects, FX.CONFIRMED);

  const preY = new AbortController(), midY = new AbortController();
  await assert.rejects(txn.run({ writeCells: [p(6, 64, 0)], softYieldSignal: preY.signal, beforeSend: () => preY.abort('owner_query'), match: () => true }, () => assert.fail('sent')), (e) => e.details.dispatch === 'notSent' && e.details.reason === 'yielded_to_owner');
  assert.equal((await txn.run({ writeCells: [p(7, 64, 0)], softYieldSignal: midY.signal, timeoutMs: 100, match: (obs) => obs.changedBlocks.some((b) => b.afterState === 'stone') }, () => { midY.abort('owner_query'); setImmediate(() => emitBlk(body, p(7, 64, 0), 'stone', 1)); })).effects, FX.CONFIRMED);
});

test('ActionTxnManager rollback (#18), sleep/actionBar, lifecycle fast-settle (SF2), and fallback slot snapshots', async () => {
  const observedArgs = [];
  const { body, bot } = createTestBody();
  body.observedBlock = (pos) => { observedArgs.push(pos); return pos?.x === 10 && pos?.y === 64 && pos?.z === 20 ? { rawName: 'dirt', stateId: 9, properties: {} } : (body._blocks.get(key(pos)) ?? { rawName: 'air', stateId: 0, properties: {} }); };
  const verifier = new PlacementVerifier(body, { timeoutMs: 1500 });
  const txn = new ActionTxnManager({ body, placementVerifier: verifier, defaultTimeoutMs: 1500, settleMs: 150 });
  assert.deepEqual([txn.settleMs, txn.graceMs], [150, 35]);

  const watchCell = p(10, 63, 20);
  body._blocks.set(key(watchCell), { rawName: 'stone', stateId: 1, properties: {} });
  const t0 = performance.now();
  const rb18 = await txn.run({ targetCells: [{ x: 10, y: 64, z: 20, expectedStates: ['farmland'] }], watchCells: [watchCell], match: (obs) => obs.changedBlocks.some((b) => b.afterState === 'farmland'), timeoutMs: 1500 }, () => {
    setTimeout(() => body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: watchCell, state: 'stone', stateId: 1, properties: {} }), 3);
    setTimeout(() => body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: p(10, 64, 20), rawName: 'dirt', state: 'dirt', stateId: 9, properties: {} }), 10);
  });
  assert.ok(performance.now() - t0 < 300 && observedArgs.length > 0 && observedArgs.every((a) => typeof a === 'object' && Number.isSafeInteger(a.x)));
  assert.deepEqual([rb18.status, rb18.effects, rb18.reason], ['blocked', FX.CONFIRMED, 'rejected_by_server']);

  const syncRb = await txn.run({ writeCells: [p(4, 64, 3)], expectedAfter: { block: 'cobblestone', expectedProps: { lit: false } }, timeoutMs: 1500, match: (obs) => obs.changedBlocks.some((b) => b.afterState === 'cobblestone') }, () => {
    body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: p(4, 64, 3), state: 'air', stateId: 0, properties: {} });
  });
  assert.deepEqual([syncRb.reason, verifier.isWriteLocked(p(4, 64, 3))], ['rejected_by_server', false]);

  // #14: Sleep open-path + actionBar confirm & reject mappings
  assert.equal((await txn.run({ trackSleep: true, timeoutMs: 150 }, () => setImmediate(() => bot.emit('sleep')))).observed.slept, true);
  assert.equal((await txn.run({ trackSleep: true, timeoutMs: 150 }, () => setImmediate(() => body.emit('actionBar', { translate: 'sleep.players_sleeping' })))).observed.sleepNote, 'waiting_other_players');
  assert.equal((await txn.run({ trackSleep: true, timeoutMs: 150 }, () => setImmediate(() => bot.emit('actionBar', { json: { translate: 'block.minecraft.bed.not_safe' } })))).reason, 'monsters_nearby');

  // SF2: lifecycle end/kicked/error, death, dimension, respawn, chunkUnload, bot chunkColumnUnload
  for (const [ev, emitFn, expectReason] of [
    ['end', () => body.emit('lifecycle', { type: 'end' }), 'disconnected'],
    ['kicked', () => body.emit('lifecycle', { type: 'kicked' }), 'disconnected'],
    ['error', () => body.emit('lifecycle', { type: 'error' }), 'disconnected'],
    ['death', () => body.emit('death'), 'death'],
    ['chunkUnload', () => body.emit('chunkUnload', { chunkX: 1, chunkZ: 1 }), 'chunk_unloaded'],
    ['colUnload', () => bot.emit('chunkColumnUnload', { x: 16, z: 16 }), 'chunk_unloaded'],
    ['dimension', () => { body._dim = 'the_nether'; body.emit('dimension', 'the_nether'); }, 'dimension_changed'],
  ]) {
    body._dim = 'overworld'; bot.game.dimension = 'overworld';
    const s0 = performance.now();
    const res = await txn.run({ writeCells: [p(18, 64, 18)], timeoutMs: 5000, match: () => false }, () => setTimeout(emitFn, 6));
    assert.ok(performance.now() - s0 < 500, `${ev} stalled`);
    assert.deepEqual([res.effects, res.reason], [FX.UNKNOWN, expectReason]);
  }

  // Fallback slotSnapshot / inventorySnapshot / bot.inventory.slots + _settleAbortedClean
  let rawSlot = { 36: { name: 'stone', count: 2 } };
  const rawBody = Object.assign(new EventEmitter(), { epoch: 1, dimension: () => 'overworld', slotSnapshot: () => rawSlot });
  const rawTxn = new ActionTxnManager({ body: rawBody, defaultTimeoutMs: 80, settleMs: 20 });
  const rawOk = await rawTxn.run({ match: (obs) => obs.changedSlots.some((s) => s.slot === 36 && s.countDelta === -1), timeoutMs: 80 }, () => { rawSlot = { 36: { name: 'stone', count: 1 } }; rawBody.emit('serverInventory', { epoch: 1 }); });
  assert.equal(rawOk.effects, FX.CONFIRMED);
  const invBody = Object.assign(new EventEmitter(), { epoch: 1, dimension: () => 'overworld', bot: Object.assign(new EventEmitter(), { game: { dimension: 'overworld' }, inventory: { slots: [null, { name: 'stone', count: 0 }, { name: 'dirt', count: 1 }] } }) });
  const mut = createMutationRecord(), ab = new AbortController();
  const abRes = await new ActionTxnManager({ body: invBody, defaultTimeoutMs: 60 }).run({ mutationRecord: mut, signal: ab.signal, match: () => false, timeoutMs: 80 }, () => ab.abort());
  abRes._settleAbortedClean();
  assert.deepEqual([abRes.reason, mut.summary().rejectedCount], ['aborted', 1]);
});

test('ActionTxnManager + PlacementVerifier shared token pool (Codex #1), simultaneous pickup, open-path fencing, and fenceTtlMs', async () => {
  let now = 10_000;
  const { body, ledger } = createTestBody();
  const verifier = new PlacementVerifier(body, { timeoutMs: 200, uncertainTtlMs: 2500, clock: () => now });
  const txn = new ActionTxnManager({ body, placementVerifier: verifier, ledger, defaultTimeoutMs: 35, settleMs: 25 });
  const botReg = { registry: { items: { 4: { name: 'cobblestone' }, 5: { name: 'dirt' } } } };
  const cobbleMatch = (pos) => (obs) => obs.changedBlocks.some((b) => b.pos.x === pos.x && b.pos.z === pos.z && b.afterState === 'cobblestone') && obs.changedSlots.some((s) => s.slot === 36 && s.before?.name === 'cobblestone' && s.countDelta === -1);

  // Codex #1: active + late write cannot double-count a single -1 debit
  const posA = p(1, 64, 2), posB = p(2, 64, 2);
  setSlot(ledger, botReg, 36, 4, 5);
  assert.equal((await txn.run({ writeCells: [posA], watchSlots: [36], timeoutMs: 25, match: cobbleMatch(posA) }, () => emitBlk(body, posA, 'cobblestone', 4))).effects, FX.UNKNOWN);
  const resB = await txn.run({ writeCells: [posB], watchSlots: [36], timeoutMs: 35, match: cobbleMatch(posB) }, () => {
    emitBlk(body, posB, 'cobblestone', 4); setSlot(ledger, botReg, 36, 4, 4); body.emit('serverInventory', { epoch: 1, dimension: 'overworld', seq: ledger.seq });
  });
  assert.deepEqual([verifier.isWriteLocked(posA), resB.effects, verifier.isWriteLocked(posB)], [false, FX.UNKNOWN, true]);
  setSlot(ledger, botReg, 36, 4, 3); body.emit('serverInventory', { epoch: 1, dimension: 'overworld', seq: ledger.seq });
  assert.equal(verifier.isWriteLocked(posB), false);

  // Late-inventory-before-late-block exclusive consumption
  const pos3 = p(3, 64, 1), pos4 = p(4, 64, 1);
  await txn.run({ writeCells: [pos3], watchSlots: [36], timeoutMs: 20, match: cobbleMatch(pos3) }, () => {});
  await txn.run({ writeCells: [pos4], watchSlots: [36], timeoutMs: 20, match: cobbleMatch(pos4) }, () => {});
  setSlot(ledger, botReg, 36, 4, 2); body.emit('serverInventory', { epoch: 1, dimension: 'overworld', seq: ledger.seq });
  emitBlk(body, pos3, 'cobblestone', 4); emitBlk(body, pos4, 'cobblestone', 4);
  assert.deepEqual([verifier.isWriteLocked(pos3), verifier.isWriteLocked(pos4)], [false, true]);
  setSlot(ledger, botReg, 36, 4, 1); body.emit('serverInventory', { epoch: 1, dimension: 'overworld', seq: ledger.seq });
  assert.equal(verifier.isWriteLocked(pos4), false);

  // Simultaneous -1 debit + +1 pickup preserves -1 evidence
  const pos5 = p(15, 64, 15);
  setSlot(ledger, botReg, 36, 4, 10);
  const simRes = await txn.run({ writeCells: [pos5], watchSlots: [36], timeoutMs: 150, match: cobbleMatch(pos5) }, () => {
    setTimeout(() => { setSlot(ledger, botReg, 36, 4, 9); body.emit('serverInventory', { epoch: 1, dimension: 'overworld', seq: ledger.seq }); }, 4);
    setTimeout(() => { setSlot(ledger, botReg, 36, 4, 10); body.emit('serverInventory', { epoch: 1, dimension: 'overworld', seq: ledger.seq }); }, 8);
    setTimeout(() => emitBlk(body, pos5, 'cobblestone', 4), 14);
  });
  assert.equal(simRes.effects, FX.CONFIRMED);

  // Open-path writeCells vs writeCells:[] watchSlots, fenceTtlMs, onLateRollback, Damage diff
  const posOpen = p(5, 64, 1);
  setSlot(ledger, botReg, 37, 5, 1);
  assert.equal((await txn.run({ writeCells: [posOpen], watchSlots: [37], settleMs: 20 }, () => { setSlot(ledger, botReg, 37, 5, 2); body.emit('serverInventory', { epoch: 1, dimension: 'overworld', seq: ledger.seq }); })).effects, FX.UNKNOWN);
  emitBlk(body, posOpen, 'dirt', 5); assert.equal(verifier.isWriteLocked(posOpen), false);
  assert.equal((await txn.run({ writeCells: [], watchSlots: [37], settleMs: 20 }, () => { setSlot(ledger, botReg, 37, 5, 3); body.emit('serverInventory', { epoch: 1, dimension: 'overworld', seq: ledger.seq }); })).effects, FX.CONFIRMED);

  const cellShort = p(20, 64, 20), cellRb = p(21, 64, 20);
  body._blocks.set(key(cellRb), { name: 'lever', stateId: 5, properties: {} });
  await txn.run({ writeCells: [cellShort], timeoutMs: 20, fenceTtlMs: 600, match: () => false }, () => {});
  now += 650; assert.deepEqual([verifier.pruneExpired(), verifier.isWriteLocked(cellShort)], [1, false]);
  await txn.run({ writeCells: [cellRb], timeoutMs: 20, fenceTtlMs: 600, onLateRollback: (pkt) => pkt.stateId === 5, match: () => false }, () => {});
  emitBlk(body, cellRb, 'lever', 5); assert.equal(verifier.isWriteLocked(cellRb), false);
  assert.equal(extractItemDamage({ type: 'compound', value: { Damage: { type: 'int', value: 7 } } }), 7);
  const bSnap = ledger.snapshotSlots(); setSlot(ledger, botReg, 37, 5, 2);
  assert.equal(diffSlotSnapshots(bSnap, ledger.snapshotSlots())[0].countDelta, -1);
});

test('PlacementVerifier: verifyPlacement/occupiedByEntity, verifyDig split geometry/lock + #15 aborted_clean, TTL, cleanup, and softYield', async () => {
  let now = 5000;
  const { body } = createTestBody();
  const verifier = new PlacementVerifier(body, { timeoutMs: 100, digConfirmTimeoutMs: 70, uncertainTtlMs: 500, clock: () => now });
  const digPos = p(1, 64, 0), digKey = key(digPos);

  let geoInPickup = null, lockInPickup = null;
  await verifier.verifyDig({ epoch: 1, pos: digPos, prevStateId: 1 }, () => {
    assert.deepEqual([verifier.isWriteLocked(digKey), verifier.isGeometryUncertain(digKey)], [true, true]);
    emitBlk(body, digPos, 'air', 0);
  }, async () => {
    geoInPickup = verifier.isGeometryUncertain(digKey); lockInPickup = verifier.isWriteLocked(digKey);
    await assert.rejects(verifier.place({ epoch: 1, pos: digPos, expectedState: 'stone' }, () => {}), (err) => err.details?.reason === 'write_fence');
  });
  assert.deepEqual([geoInPickup, lockInPickup, verifier.isWriteLocked(digKey)], [false, true, false]);

  await assert.rejects(verifier.verifyDig({ epoch: 1, pos: digPos, prevStateId: 1 }, () => emitBlk(body, digPos, 'air', 0), async () => {
    emitBlk(body, digPos, 'stone', 1); assert.equal(verifier.isGeometryUncertain(digKey), true);
  }), { code: E.UNCONFIRMED_EFFECT });
  now += 600; assert.equal(verifier.isWriteLocked(digKey), false);

  // #15: verifyDig awaits microtask aborted_clean rejection on signal abort, preserving FX.CONFIRMED without fence
  const ac15 = new AbortController(), mut15 = createMutationRecord();
  const dig15 = verifier.verifyDig({ epoch: 1, pos: p(3, 64, 3), prevStateId: 10, signal: ac15.signal, mutationRecord: mut15 }, () => new Promise((_, rej) => {
    ac15.signal.addEventListener('abort', () => queueMicrotask(() => rej(new ContractError(E.INTERRUPTED, 'aborted', { details: { dispatch: 'sent', effects: FX.CONFIRMED, reason: 'aborted_clean' } }))), { once: true });
  }));
  await delay(5); ac15.abort(new ContractError(E.INTERRUPTED, 'preempt'));
  await assert.rejects(dig15, (err) => err.details?.effects === FX.CONFIRMED && err.details?.reason === 'aborted_clean');
  assert.deepEqual([verifier.uncertainCells.size, mut15.summary().pendingCount], [0, 0]);

  // observedExisting, occupiedByEntity via verifyPlacement, active write immune to TTL, softYieldSignal object/string
  const existing = await verifier.place({ epoch: 1, pos: digPos, expectedState: 'stone', observedExisting: { epoch: 1, pos: digPos, state: 'stone' } }, () => assert.fail('sent'));
  assert.deepEqual([existing.alreadySatisfied, existing.confirmed], [true, false]);
  body.nearbyEntities = () => [{ id: 9, name: 'cow', type: 'animal', pos: { x: 2.5, y: 64, z: 0.5 }, width: 0.9, height: 1.4 }];
  assert.equal(occupiedByEntity(body, p(2, 64, 0), 'stone'), true);
  await assert.rejects(verifyPlacement(body, verifier, { epoch: 1, pos: p(2, 64, 0), block: 'stone' }, { signal: new AbortController().signal, guard: () => {} }), (e) => e.code === E.BODY_BUSY && e.details?.reason === 'occupied_by_entity' && e.details?.dispatch === 'notSent');
  body.nearbyEntities = () => [];

  const activeCell = p(11, 64, 10);
  assert.equal((await verifier.place({ epoch: 1, pos: activeCell, expectedState: 'stone' }, () => { now += 5000; assert.equal(verifier.pruneExpired(), 0); emitBlk(body, activeCell, 'stone', 1); })).confirmed, true);
  for (const reason of [{ reason: 'yielded_to_owner', source: 'owner_chat' }, 'yielded_to_owner']) {
    const softAc = new AbortController(); softAc.abort(reason);
    await assert.rejects(verifier.place({ epoch: 1, pos: p(12, 64, 10), expectedState: 'stone', softYieldSignal: softAc.signal }, () => true), (e) => e instanceof ContractError && e.code === E.INTERRUPTED && e.details?.dispatch === 'notSent' && e.details?.reason === 'yielded_to_owner');
  }

  // Fallback scalar debit mode, invalid footprint, chunkUnload & epoch cleanup
  const bareBody = Object.assign(new EventEmitter(), { epoch: 1, inv: { oak_planks: 2 }, seq: 0, dimension: () => 'overworld', authoritativeCount: (n) => bareBody.inv[n] ?? 0, authoritativeInventorySeq: () => bareBody.seq });
  const bareV = new PlacementVerifier(bareBody, { timeoutMs: 35 });
  await assert.rejects(bareV.place({ epoch: 1, pos: p(1, 64, 0), expectedState: 'oak_planks', footprint: [] }, () => {}), { code: E.BAD_ARGUMENT });
  await assert.rejects(bareV.place({ epoch: 1, pos: p(1, 64, 0), expectedState: 'oak_planks', before: 2, startSeq: 0 }, () => { bareBody.inv.oak_planks--; bareBody.emit('serverInventory', { epoch: 1, seq: 0 }); bareBody.emit('serverBlock', { epoch: 1, pos: p(1, 64, 0), state: 'oak_planks' }); }), { code: E.UNCONFIRMED_EFFECT });
  bareBody.emit('chunkUnload', { chunkX: 0, chunkZ: 0 }); assert.equal(bareV.isWriteLocked(p(1, 64, 0)), false);
  const heldP = bareV.place({ epoch: 1, pos: p(2, 64, 0), expectedState: 'oak_planks' }, () => {});
  bareBody.epoch = 2; bareBody.emit('epoch', 2); await assert.rejects(heldP, { code: E.UNCONFIRMED_EFFECT });
  // Multi-cell footprint placement + debit confirmation + rollback invalidation
  bareBody.inv.oak_door = 2; bareBody.seq = 1;
  const fp = [
    { pos: p(3, 64, 0), expectedStates: ['oak_door'], expectedProps: { half: 'lower' }, allowedStateIds: [10] },
    { pos: p(3, 65, 0), expectedStates: ['oak_door'], expectedProps: { half: 'upper' }, allowedStateIds: [11] },
  ];
  const fpDone = bareV.place({ epoch: 2, pos: p(3, 64, 0), expectedState: 'oak_door', expectedItem: 'oak_door', before: 2, startSeq: 1, footprint: fp, receiptScope: () => true }, () => {
    bareBody.inv.oak_door = 1; bareBody.seq = 2;
    bareBody.emit('serverInventory', { epoch: 2, seq: 2 });
    bareBody.emit('serverBlock', { epoch: 2, pos: p(3, 64, 0), state: 'oak_door', stateId: 10, properties: { half: 'lower' } });
    bareBody.emit('serverBlock', { epoch: 2, pos: p(3, 65, 0), state: 'oak_door', stateId: 11, properties: { half: 'upper' } });
  });
  assert.equal((await fpDone).confirmed, true);
  assert.equal(bareV.activeFencedCount(), 0);
});

test('BodyPort contract, fall-water arbitration, worldSnapshot/observeBox/threatSample, execute() routing, and FakeBodyAdapter dig/find/use', async () => {
  assert.ok(BodyIndex.BodyPort === BodyPort && !('FakeBodyAdapter' in BodyIndex) && !('FakeBodyAdapter' in BodyPortMod) && Object.getPrototypeOf(FakeBodyAdapter.prototype) === BodyPort.prototype);

  // Bare BodyPort defaults, NOT_CONNECTED guards, and fall-water arbiter lifecycle
  const bare = new BodyPort();
  assert.deepEqual([bare.readinessState(), bare.hasActiveHazard('lava'), bare.express('wave'), bare.telemetry(), bare.tacticalFrame(), bare.observedBlock(p(0, 64, 0)), bare.bedWorks(), bare.requestFallWaterPreempt(), bare.tryAcquireFallWaterLease({ epoch: 0, stopGeneration: 0 })], ['ready/available', false, false, null, null, null, true, false, null]);
  assert.deepEqual([bare.findRecipes({}), bare.knownContainers(), bare.authoritativeInventorySeq()], [[], [], 0]);
  bare.releaseControlKeys(); bare.recordForegroundAnchor({});
  bare.setAutonomyPolicy({ autoDefend: false, fallWaterReflex: true });
  bare.setStopGeneration(3, 100); bare.setStopGeneration(2, 200);
  assert.deepEqual([bare.autoDefend, bare.fallWaterReflex, bare.stopGeneration], [false, true, 3]);
  for (const m of ['connect', 'waitForSpawn', 'disconnect', 'stopControls', 'snapshot', 'blockAt', 'navigationHost', 'probeNavigation', 'isFullBlock', 'slotSnapshot', 'findBlocks', 'inspectWindow', 'wait', 'look', 'control', 'move', 'equipItem', 'use', 'digAt', 'attackEntity', 'drop', 'window', 'preparePlacement', 'placementInput', 'sendPlacement', 'nearbyEntities', 'lookAt', 'droppedItems', 'chat']) {
    assert.throws(() => bare[m]({}, {}), { code: E.NOT_CONNECTED });
  }

  assert.throws(() => bare.bindFallWaterArbiter({}, { halted: false }), { code: E.BAD_ARGUMENT });
  const stopLatch = { halted: false, stopGeneration: 3 };
  const resumed = [];
  const arbiter = { body: bare, dirty: false, revoking: false, lease: { id: 'fg' }, pausedLease: { id: 'fg' }, canPreempt: () => true, acquire: () => { const c = new AbortController(); return { signal: c.signal, guard: () => c.signal.throwIfAborted() }; }, release: () => { arbiter.lease = null; }, resume: (l) => resumed.push(l) };
  assert.throws(() => bare.bindFallWaterArbiter(arbiter, stopLatch, { onPreempt: 1 }), { code: E.BAD_ARGUMENT });
  assert.throws(() => bare.bindFallWaterArbiter(arbiter, stopLatch, { onRelease: 1 }), { code: E.BAD_ARGUMENT });
  let preempted = 0, customRel = 0;
  bare.bindFallWaterArbiter(arbiter, stopLatch, { onPreempt: () => { preempted++; } });
  assert.deepEqual([bare.requestFallWaterPreempt({ y: 80 }), preempted], [true, 1]);
  arbiter.lease = null;
  bare.verifier.uncertainCells.add('1,64,1');
  assert.equal(bare.tryAcquireFallWaterLease({ epoch: 0, stopGeneration: 3, targetCells: [p(1, 64, 1)] }), null);
  assert.equal(bare.tryAcquireFallWaterLease({ epoch: 0, stopGeneration: 3 }), null); // snapshot throws -> conservative basin block
  bare.verifier.uncertainCells.clear();
  const fwLease = bare.tryAcquireFallWaterLease({ epoch: 0, stopGeneration: 3 });
  fwLease.guard();
  let fwReport = null;
  bare.on('fallWater', (r) => { fwReport = r; });
  fwLease.release({ effects: FX.UNKNOWN });
  assert.deepEqual([arbiter.dirty, fwReport.effects, resumed.length], [true, FX.UNKNOWN, 1]);
  arbiter.dirty = false;
  bare.bindFallWaterArbiter(arbiter, stopLatch, { onRelease: () => { customRel++; } });
  const fw2 = bare.tryAcquireFallWaterLease({ epoch: 0, stopGeneration: 3 });
  bare.setAutonomyPolicy({ fallWaterReflex: false });
  assert.throws(() => fw2.guard(), { code: E.INTERRUPTED });
  fw2.release({ effects: FX.CONFIRMED });
  assert.equal(customRel, 1);
  bare.bindAutonomyStack({ id: 'stack' }, stopLatch, { arbiter });
  assert.equal(bare.autonomyAuthority.stack.id, 'stack');

  // FakeBodyAdapter covering BodyPort worldSnapshot, observeBlocks/observeBox, toolSnapshot, threatSample, resampleReflex, execute() across all 13 capabilities
  const b = new FakeBodyAdapter({
    position: { x: 0.5, y: 64, z: 0.5 },
    inventorySlots: { 36: { name: 'wooden_axe', count: 1, enchants: [{ name: 'silk_touch', lvl: 1 }] }, 37: { name: 'iron_pickaxe', count: 1 }, 38: { name: 'cooked_beef', count: 2 }, 39: { name: 'bow', count: 1 }, 40: { name: 'arrow', count: 4 }, 45: { name: 'shield', count: 1 } },
  });
  b.connect('local', 1);
  const ac = new AbortController(), ctx = { epoch: 1, signal: ac.signal, guard: () => ac.signal.throwIfAborted() };
  b.worldQuery = () => ({ sectionRev: 7 });
  b.navigationMemory = { epoch: 1, dimension: 'overworld', pendingDoors: new Set(['4,64,0']) };
  b.setBlock(p(1, 64, 0), 'water', { level: 0 });
  b.setBlock(p(2, 64, 0), null);
  b.setBlock(p(3, 64, 0), 'stone'); b.predictions.set('3,64,0', 'stone');
  b.setBlock(p(4, 64, 0), 'oak_door');
  b.excludedDropIds = new Set([999]);

  const ws = b.worldSnapshot({ tag: 'u' });
  assert.equal(ws.sectionRev, 7);
  assert.deepEqual([ws.readCell(null).state, ws.readCell(p(1, 64, 0)).state, ws.readCell(p(2, 64, 0)).state, ws.readCell(p(3, 64, 0)).state, ws.readCell(p(4, 64, 0)).state], ['unloaded', 'known', 'unloaded', 'uncertain', 'uncertain']);
  assert.throws(() => b.authorize('place', p(2, 64, 0)), { code: E.NO_PATH });
  assert.deepEqual([b.isPassable(p(0, 64, 0)), b.blocksSight(p(3, 64, 0)), b.bedWorks()], [true, true, true]);
  b.worldDimension = 'the_nether'; assert.equal(b.bedWorks(), false); b.worldDimension = 'overworld';

  const obsBlocks = await b.execute('mc.observe', { what: 'blocks', positions: [p(1, 64, 0), p(2, 64, 0), p(3, 64, 0)], includeProps: true }, ctx);
  assert.deepEqual(obsBlocks.blocks.map((x) => x.state), ['known', 'unloaded', 'uncertain']);
  assert.equal((await b.execute('mc.observe', { what: 'blocks', positions: [p(1, 64, 0)] }, ctx)).blocks[0].block, 'water');
  assert.throws(() => b.execute('mc.observe', { what: 'blocks', positions: [p(49, 64, 0)] }, ctx), { code: E.BAD_ARGUMENT });

  const obsBox = await b.execute('mc.observe', { what: 'box', min: p(1, 64, 0), max: p(3, 64, 0), includeProps: true }, ctx);
  assert.deepEqual([obsBox.complete, obsBox.rle.length], [false, 3]);
  assert.equal((await b.execute('mc.observe', { what: 'box', min: p(1, 64, 0), max: p(1, 64, 0) }, ctx)).complete, true);
  for (const bad of [{ min: { x: 1.5, y: 64, z: 0 }, max: p(2, 64, 0) }, { min: p(5, 64, 0), max: p(1, 64, 0) }, { min: p(0, 64, 0), max: p(20, 84, 20) }, { min: p(0, 64, 0), max: p(49, 64, 0) }]) {
    assert.throws(() => b.observeBox(bad), { code: E.BAD_ARGUMENT });
  }
  assert.ok((await b.execute('mc.observe', { what: 'state' }, ctx)).activeJob === undefined);
  assert.ok(Array.isArray((await b.execute('mc.observe', { what: 'scan', radius: 4 }, ctx)).grid));
  assert.ok(Array.isArray((await b.execute('mc.observe', { what: 'containers', radius: 8 }, ctx)).containers));
  assert.ok((await b.execute('mc.observe', { what: 'window' }, ctx)) !== undefined);

  // Stale epoch scope check after observe
  b.setEpoch(2); assert.equal(ws.readCell(p(1, 64, 0)).reason, 'scope_stale'); b.setEpoch(1);

  // mc.find (blocks, entities, drops, recipes), mc.look/control/move/equip/use(reflex)/dig/attack/drop/window + reflex outcome sink
  b.entities = [
    { id: 12, name: 'skeleton', type: 'mob', pos: { x: 6, y: 64, z: 0 }, hp: 4 },
    { id: 13, item: 'diamond', count: 1, pos: { x: 2.5, y: 64, z: 0.5 } },
    { id: 13, item: 'diamond', count: 1, pos: { x: 2.5, y: 64, z: 0.5 } },
  ];
  assert.equal((await b.execute('mc.find', { kind: 'entities', category: 'hostile', radius: 10 }, ctx)).length, 1);
  assert.equal((await b.execute('mc.find', { kind: 'drops', name: 'diamond', radius: 5 }, ctx)).length, 1);
  assert.ok(Array.isArray((await b.execute('mc.find', { kind: 'recipes', name: 'stick' }, ctx)).recipes));
  assert.ok(Array.isArray(await b.execute('mc.find', { kind: 'blocks', names: ['#fluids'], radius: 8 }, ctx)));

  const outcomes = [];
  b.recordReflexOutcome = (o) => outcomes.push(o);
  b.reflexContext = () => ({ hazard: 'hunger' });
  await b.execute('mc.wait', { durationMs: 1 }, { ...ctx, isReflex: true });
  await b.execute('mc.use', { via: 'held', held: 'cooked_beef', gesture: 'tap' }, { ...ctx, isReflex: true });
  await b.execute('mc.use', { via: 'held', held: 'golden_apple', gesture: 'tap' }, { ...ctx, isReflex: true });
  await b.execute('mc.look', { yaw: 0, pitch: 0 }, { ...ctx, isReflex: true, jobId: 'reflex', action: 'mc.look' });
  await b.execute('mc.control', { action: 'jump', durationMs: 1 }, ctx);
  await assert.rejects(async () => b.execute('mc.unknown', {}, { ...ctx, isReflex: true }), { code: E.API_UNKNOWN });
  assert.ok(outcomes.length >= 3 && outcomes.at(-1).threw === true);

  let lastSlotSeen;
  const origCount = b.count.bind(b);
  b.count = (n, lastSlot = 45) => { lastSlotSeen = lastSlot; return origCount(n, lastSlot); };
  assert.equal(b.authoritativeCount('arrow', 44), 4);
  assert.equal(lastSlotSeen, 44);
  b.heldItem = 'iron_pickaxe';
  assert.equal(b.toolSnapshot().usableTools.find((t) => t.name === 'iron_pickaxe')?.slot, 36);
  b.clearRay = () => false;
  assert.equal(b.threatSample().threats[0].rangedLos, false);
  assert.deepEqual(b.resampleReflex({ id: 'mc.move', targetId: 12, args: { awayFrom: p(0, 64, 0) } }).args.awayFrom, { x: 6, y: 64, z: 0 });
  assert.equal(b.resampleReflex({ id: 'mc.wait' }).id, 'mc.wait');
  b.entities = [];
  assert.equal(b.resampleReflex({ id: 'mc.move', targetId: 12, args: { awayFrom: p(0, 64, 0) } }), null);

  // Same-stack Silk Touch + harvestTools on diamond_ore, deferred drops on collect:false, policy-blocked mc.use & friendly fire
  const orePos = p(1, 64, 1);
  b.setBlock(orePos, 'diamond_ore'); b.heldItem = 'wooden_axe';
  assert.equal((await b.execute('mc.dig', { pos: orePos, requireDrops: true, collect: true }, ctx)).obtained, 1);
  assert.deepEqual([b.count('diamond'), b.count('diamond_ore')], [1, 0]);
  b.setBlock(orePos, 'stone');
  assert.equal((await b.execute('mc.dig', { pos: orePos, collect: false, requireDrops: true }, ctx)).obtained, 0);
  b.collectNearbyDrops(); assert.equal(b.count('cobblestone'), 1);
  b.setBlock(orePos, 'poppy'); b.heldItem = 'cobblestone';
  assert.equal((await b.execute('mc.use', { via: 'block', aim: { pos: orePos }, want: { block: 'cobblestone' } }, ctx)).reason, 'policy_denied');
  b.heldItem = 'bow';
  b.entities.push({ id: 71, name: 'Alex', username: 'Alex', type: 'player', pos: { x: 5.5, y: 64, z: 0.5 } });
  await assert.rejects(() => b.execute('mc.use', { via: 'held', gesture: 'fire', aim: { entityId: 71 } }, ctx), { code: E.POLICY_DENIED });
});

test('placement-spec validates props, resolves items, compiles all MC 1.20.1 families + 1,003-block sweep, and tool transforms', () => {
  const { terrain: t, setBlock } = createTerrainFixture(63);
  const target = p(4, 65, 4);

  const rep = validatePropsAgainstDefs(t.data.blocksByName.repeater, { delay: 3, facing: 'east', locked: true });
  assert.ok(rep.allowedStateIds.length >= 1 && rep.expectedProps.delay === 3);
  assert.deepEqual(validatePropsAgainstDefs([{ name: 'open', type: 'bool', num_values: 2 }, { name: 'age', type: 'int', num_values: 3 }], { open: true, age: 2 }).allowedStateIds, [2]);
  for (const bad of [{ delay: 5 }, { facing: 'up' }, { locked: 'yes' }, { bogus: true }]) assert.throws(() => validatePropsAgainstDefs(t.data.blocksByName.repeater, bad), { code: E.BAD_ARGUMENT });

  assert.deepEqual(resolveItemToPlacementBlocks(t.data, 'torch'), ['torch', 'wall_torch']);
  assert.deepEqual(resolveItemToPlacementBlocks(t.data, 'oak_sign'), ['oak_sign', 'oak_wall_sign']);
  assert.deepEqual(resolveItemToPlacementBlocks(t.data, 'redstone'), ['redstone_wire']);
  assert.deepEqual(resolveItemToPlacementBlocks(t.data, 'wheat_seeds'), ['wheat']);
  assert.deepEqual(resolveItemToPlacementBlocks(t.data, 'powder_snow_bucket'), ['powder_snow']);
  assert.deepEqual([isPlaceableBlockItem(t.data, 'stick'), isPlaceableBlockItem(t.data, 'hopper')], [false, true]);

  assert.equal(compilePlacementSpec(t, { pos: target, block: 'stone' }).kind, 'full');
  assert.deepEqual(compilePlacementSpec(t, { pos: target, block: 'oak_log', props: { axis: 'x' } }).supportFaces, ['west', 'east']);
  assert.throws(() => compilePlacementSpec(t, { pos: target, block: 'stone', props: { axis: 'y' } }), { code: E.BAD_ARGUMENT });
  for (const [blk, item, states] of [['torch', 'torch', ['torch', 'wall_torch']], ['wall_torch', 'torch', ['wall_torch']], ['soul_torch', 'soul_torch', ['soul_torch', 'soul_wall_torch']], ['redstone_wall_torch', 'redstone_torch', ['redstone_wall_torch']]]) {
    const s = compilePlacementSpec(t, { pos: target, block: blk });
    assert.deepEqual([s.kind, s.expectedItem, s.collisionBoxes, s.footprint[0].expectedStates], ['torch', item, [], states]);
  }
  assert.deepEqual(compilePlacementSpec(t, { pos: target, block: 'torch', props: { facing: 'east' } }).supportFaces, ['west']);

  assert.equal(compilePlacementSpec(t, { pos: target, block: 'oak_slab', props: { type: 'top' } }).clickHeight, 0.75);
  assert.throws(() => compilePlacementSpec(t, { pos: target, block: 'oak_slab', props: { type: 'double' } }), { code: E.BAD_ARGUMENT });
  setBlock(p(2, 65, 2), { name: 'oak_slab', properties: { type: 'bottom', waterlogged: false } });
  const merged = compilePlacementSpec(t, { pos: p(2, 65, 2), block: 'oak_slab', props: { type: 'double' } });
  assert.deepEqual([merged.inPlaceMerge, merged.existingSlabType, merged.supportFaces], [true, 'bottom', ['up']]);

  assert.throws(() => compilePlacementSpec(t, { pos: p(3, 64, 3), block: 'oak_stairs', props: { facing: 'north', half: 'bottom', shape: 'outer_left' } }), { code: E.BAD_ARGUMENT });
  setBlock(p(3, 64, 2), { name: 'oak_stairs', properties: { facing: 'west', half: 'bottom' } });
  assert.equal(compilePlacementSpec(t, { pos: p(3, 64, 3), block: 'oak_stairs', props: { facing: 'north', half: 'bottom', shape: 'outer_left' } }).footprint[0].expectedProps.shape, 'outer_left');

  assert.deepEqual(['glass_pane', 'oak_fence', 'iron_bars'].map((b) => compilePlacementSpec(t, { pos: target, block: b }).kind), ['pane', 'fence', 'iron_bars']);
  assert.equal(compilePlacementSpec(t, { pos: target, block: 'chest', props: { type: 'single' } }).requireSneakIfAdjacentChest, true);
  setBlock(p(5, 65, 4), { name: 'chest', properties: { facing: 'north', type: 'single' } });
  assert.equal(compilePlacementSpec(t, { pos: target, block: 'chest' }).footprint[0].expectedProps.facing, 'north');
  assert.equal(compilePlacementSpec(t, { pos: target, block: 'barrel', props: { facing: 'up' } }).pitchHint, -Math.PI / 2);
  assert.equal(compilePlacementSpec(t, { pos: target, block: 'oak_trapdoor', props: { half: 'top', facing: 'west' } }).clickHeight, 0.75);

  const door = compilePlacementSpec(t, { pos: target, block: 'oak_door', props: { facing: 'east' } });
  assert.deepEqual([door.footprint.length, door.footprint[1].pos], [2, p(4, 66, 4)]);
  assert.throws(() => compilePlacementSpec(t, { pos: target, block: 'oak_door', props: { half: 'upper' } }), { code: E.BAD_ARGUMENT });
  const bed = compilePlacementSpec(t, { pos: target, block: 'red_bed', props: { facing: 'east' } });
  assert.deepEqual([bed.footprint[1].pos, bed.allowSupport(target, p(5, 65, 4))], [p(5, 65, 4), false]);
  assert.throws(() => compilePlacementSpec(t, { pos: target, block: 'red_bed', props: { part: 'head' } }), { code: E.BAD_ARGUMENT });
  assert.equal(compilePlacementSpec(t, { pos: target, block: 'sunflower' }).isMultiCell, true);
  assert.throws(() => compilePlacementSpec(t, { pos: target, block: 'sunflower', props: { half: 'upper' } }), { code: E.BAD_ARGUMENT });

  setBlock(p(2, 63, 2), 'farmland'); setBlock(p(4, 63, 2), 'soul_sand');
  const wheat = compilePlacementSpec(t, { pos: p(2, 64, 2), block: 'wheat' });
  assert.deepEqual([wheat.kind, wheat.expectedItem, wheat.allowSupport(p(2, 64, 2), p(2, 63, 2)), wheat.allowSupport(p(4, 64, 2), p(4, 63, 2))], ['crop', 'wheat_seeds', true, false]);
  assert.equal(compilePlacementSpec(t, { pos: p(4, 64, 2), block: 'nether_wart' }).allowSupport(p(4, 64, 2), p(4, 63, 2)), true);

  assert.throws(() => compilePlacementSpec(t, { pos: target, block: 'hopper', props: { facing: 'up' } }), { code: E.BAD_ARGUMENT });
  assert.deepEqual(compilePlacementSpec(t, { pos: target, block: 'hopper', props: { facing: 'east' } }).supportFaces, ['east']);
  assert.deepEqual(compilePlacementSpec(t, { pos: target, block: 'lever', props: { face: 'ceiling', facing: 'north' } }).supportFaces, ['up']);
  assert.deepEqual(compilePlacementSpec(t, { pos: target, block: 'bell', props: { attachment: 'single_wall', facing: 'north' } }).supportFaces, ['south']);
  assert.deepEqual(compilePlacementSpec(t, { pos: target, block: 'lantern', props: { hanging: true } }).supportFaces, ['up']);
  assert.deepEqual(compilePlacementSpec(t, { pos: target, block: 'pointed_dripstone', props: { vertical_direction: 'down' } }).supportFaces, ['up']);
  assert.deepEqual(compilePlacementSpec(t, { pos: target, block: 'spore_blossom' }).supportFaces, ['up']);
  assert.deepEqual(compilePlacementSpec(t, { pos: target, block: 'shulker_box', props: { facing: 'north' } }).supportFaces, ['south']);
  assert.equal(compilePlacementSpec(t, { pos: target, block: 'observer', props: { facing: 'up' } }).pitchHint, Math.PI / 2);
  assert.equal(compilePlacementSpec(t, { pos: target, block: 'anvil', props: { facing: 'east' } }).kind, 'anvil');
  setBlock(p(3, 65, 4), 'scaffolding');
  const scaff = compilePlacementSpec(t, { pos: target, block: 'scaffolding' });
  assert.deepEqual([scaff.allowSupport(target, p(3, 65, 4)), scaff.allowSupport(target, p(5, 65, 4))], [true, false]);
  assert.deepEqual([hasSturdySupport(t.describe({ name: 'oak_slab', properties: { type: 'top' } }), { x: 0, y: 1, z: 0 }), hasSturdySupport(t.describe({ name: 'oak_slab', properties: { type: 'bottom' } }), { x: 0, y: 1, z: 0 })], [true, false]);

  const allBlocks = Object.keys(t.data.blocksByName);
  assert.equal(allBlocks.length, 1003);
  let compiledCount = 0;
  for (const name of allBlocks) {
    try { const s = compilePlacementSpec(t, { pos: p(8, 65, 8), block: name }); assert.ok(s.footprint[0].allowedStateIds.length >= 1); compiledCount++; }
    catch (err) { assert.equal(err.code, E.BAD_ARGUMENT, name); }
  }
  assert.ok(compiledCount > 900);

  assert.deepEqual([isTransformToolItem('iron_hoe'), isTransformToolItem('stick')], [true, false]);
  assert.deepEqual([
    resolveToolTransformSpec('stone_hoe', 'dirt')?.expectedBlock,
    resolveToolTransformSpec('stone_hoe', 'dirt', 'stone'),
    resolveToolTransformSpec('iron_shovel', 'grass_block')?.expectedBlock,
    resolveToolTransformSpec('iron_shovel', 'campfire')?.expectedProps?.lit,
    resolveToolTransformSpec('iron_axe', 'oak_log')?.expectedBlock,
    resolveToolTransformSpec('iron_axe', 'waxed_copper_block')?.expectedBlock,
    resolveToolTransformSpec('iron_axe', 'oxidized_copper')?.expectedBlock,
  ], ['farmland', null, 'dirt_path', false, 'stripped_oak_log', 'copper_block', 'weathered_copper']);
});

test('dig-763, input-763, real cutBlock + abortable + installDig763 (Review MF-1), and digAt listener cleanup (SF3)', async () => {
  assert.deepEqual([{ x: 0, y: -1, z: 0 }, { x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: -1 }, { x: 0, y: 0, z: 1 }, { x: -1, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }].map(faceNormalToDirection), [0, 1, 2, 3, 4, 5]);
  const wA = []; let deactivated = false, swapped = null;
  const botA = { entity: { position: { x: 0.5, y: 64, z: 0.5 }, yaw: 0, pitch: 0, onGround: true, eyeHeight: 1.62 }, quickBarSlot: 2, usingHeldItem: false, _client: { write: (type, data) => wA.push({ type, data }) }, deactivateItem: () => { deactivated = true; }, setQuickBarSlot: (s) => { swapped = s; } };
  sendPositionLookSync(botA, { ...computeLookAngles({ x: 0.5, y: 65.62, z: 0.5 }, { x: 2.5, y: 63.88, z: 0.5 }), onGround: true });
  sendUseItem(botA, { hand: 0, instant: true });
  sendBlockPlace(botA, { pos: p(1, 64, 2), normal: { x: 0, y: 1, z: 0 }, hand: 1 });
  sendUseEntity(botA, { id: 88 }, { hand: 1, sneaking: true });
  sendArmSwing(botA, 0);
  assert.equal(nextSequenceId(botA), 3);
  resetSequenceCounter(botA);
  assert.deepEqual([nextSequenceId(botA), cancelHeldUse(botA, { isBow: true }), swapped, deactivated, cancelHeldUse(botA, { isBow: true, hand: 1 })], [1, true, 3, false, false]);

  {
    const { bot, ledger, writes, getFakeAir } = createDigBot(15);
    resetSequenceCounter(bot);
    const ctrl = createDig763Controller(bot, { ledger, getEpoch: () => 1, getDimension: () => 'overworld', confirmTimeoutMs: 120 });
    const blk = { name: 'stone', stateId: 1, diggable: true, position: p(1, 64, 0), digTime: () => 15 };
    const sess = ctrl.startDig(blk, 'ignore', { x: -1, y: 0, z: 0 });
    bot._client.emit('acknowledge_player_digging', { sequenceId: 1 });
    await delay(25);
    assert.deepEqual([ctrl.ackWatermark, sess.state, getFakeAir()], [1, DIG_STATES.FINISHED, 0]);
    ledger.apply(bot, { windowId: 0, slot: 36, item: { present: false } }, false);
    bot.heldItem = null; bot.emit('heldItemChanged', null); ctrl.stopDigging();
    assert.equal(writes.filter((w) => w.data.status === 1).length, 0);
    bot._client.emit('multi_block_change', { chunkCoordinates: { x: 0, y: 4, z: 0 }, records: [(0n << 12n) | (1n << 8n)] });
    assert.equal((await sess.promise).state, DIG_STATES.MATCHED);
  }
  {
    const { bot, writes } = createDigBot(500); resetSequenceCounter(bot);
    const ac = new AbortController();
    const pDig = createDig763Controller(bot, { confirmTimeoutMs: 120 }).dig({ position: new Vec3(1, 64, 0), name: 'stone', stateId: 1 }, 'ignore', 'auto', { signal: ac.signal });
    setTimeout(() => ac.abort(), 15);
    await assert.rejects(pDig, (e) => e.code === E.INTERRUPTED && e.details?.effects === FX.CONFIRMED && e.details?.reason === 'aborted_clean');
    assert.ok(writes.some((w) => w.type === 'block_dig' && w.data.status === 1));
  }
  {
    const { bot } = createDigBot(0); resetSequenceCounter(bot);
    const sess = createDig763Controller(bot, { confirmTimeoutMs: 120 }).startDig({ position: new Vec3(1, 64, 0), name: 'stone', stateId: 1 }, 'ignore', 'auto');
    sess.cancel('aborted');
    const r = await sess.promise;
    assert.deepEqual([r.state, r.effects], [DIG_STATES.CANCELLED, FX.UNKNOWN]);
  }
  {
    const { bot } = createDigBot(10); resetSequenceCounter(bot);
    const pRej = createDig763Controller(bot, { confirmTimeoutMs: 200 }).dig({ position: new Vec3(1, 64, 0), name: 'stone', stateId: 1 }, 'ignore', 'auto');
    setTimeout(() => bot._client.emit('block_change', { location: p(1, 64, 0), type: 1 }), 25);
    await assert.rejects(pRej, (e) => e.code !== E.UNCONFIRMED_EFFECT && e.details?.effects === FX.CONFIRMED && e.details?.reason === 'rejected_by_server');
  }
  {
    const { bot, writes } = createDigBot(500);
    createDig763Plugin({ confirmTimeoutMs: 80 })(bot);
    let resolveLook; bot.lookAt = () => new Promise((r) => { resolveLook = r; });
    const ac = new AbortController();
    const pPrep = bot.dig({ name: 'stone', stateId: 1, position: p(1, 64, 0) }, true, 'auto', { signal: ac.signal });
    await delay(8); ac.abort(new ContractError(E.INTERRUPTED, 'cancel_prepare'));
    await assert.rejects(pPrep, (e) => e.details?.dispatch === 'notSent');
    resolveLook?.(); await delay(8);
    assert.equal(writes.length, 0);
  }

  // Review MF-1: real cutBlock + real abortable op.wait + real installDig763
  {
    const pos = p(4, 64, 4);
    const { bot, writes } = createDigBot(500);
    const blk = { name: 'stone', type: 1, stateId: 1, position: pos, diggable: true, hardness: 1.5, canHarvest: () => true, digTime: () => 500 };
    bot.entity.position = new Vec3(2.5, 64, 4.5); bot.blockAt = () => blk;
    installDig763(bot, { getEpoch: () => 1, getDimension: () => 'overworld', confirmTimeoutMs: 400 });
    const { terrain, setBlock } = createTerrainFixture(63); setBlock(pos, 'stone');
    const host = {
      ...digAndPlaceDriverMethods, epoch: 1, profile: { name: 'survival' }, session: { bot, activeDigKeys: new Map(), foregroundAnchors: [] },
      data: { blockLoot: { stone: { drops: [{ item: 'cobblestone' }] } } }, ledger: { item: (s) => (s === 36 ? bot.heldItem : null) },
      terrain: () => terrain, ownAirSupply: () => 300, ownOxygenLevel: () => 20, track: (pr) => Promise.resolve(pr), rawBlock: () => blk,
      workWitness: () => ({ ok: true, witness: { hit: { pos, normal: { x: -1, y: 0, z: 0 }, point: { x: 4, y: 64.5, z: 4.5 } } } }),
      miningChoice: () => ({ ok: true, timeMs: 500, item: bot.heldItem, swap: false }), equip: async () => {}, aimOnWire: async () => {},
      authoritativeItems: () => [{ slot: 36, name: 'iron_pickaxe', type: 10, count: 1 }], coupledDigCells: () => [pos], recordForegroundAnchor: () => {}, dimension: () => 'overworld',
    };
    const ac = new AbortController();
    const op = deriveOperationContext({ bot, epoch: 1, signal: ac.signal, guard: () => ac.signal.throwIfAborted(), wait: (pr) => abortable(host.track(pr), ac.signal), mutationRecord: createMutationRecord() });
    const pv = new PlacementVerifier(Object.assign(new EventEmitter(), { epoch: 1, dimension: () => 'overworld', authoritativeInventorySeq: () => 0, authoritativeCount: () => 0 }), { timeoutMs: 400, digConfirmTimeoutMs: 400 });
    const origW = bot._client.write;
    bot._client.write = (name, data) => { origW(name, data); if (name === 'block_dig' && data.status === 0) queueMicrotask(() => ac.abort(new ContractError(E.INTERRUPTED, 'reflex_preempt'))); };
    await assert.rejects(host.cutBlock(blk, pos, op, () => {}, pv, {}), (e) => e.details?.effects === FX.CONFIRMED && e.details?.reason === 'aborted_clean');
    assert.deepEqual([pv.isWriteLocked('4,64,4'), op.mutationRecord.hasPendingMutation(), writes.some((w) => w.type === 'block_dig' && w.data.status === 1)], [false, false, true]);
  }

  // SF3: digAt collect:false removes abort listener
  let added = 0, removed = 0;
  const fakeSig = { aborted: false, addEventListener: (ev) => { if (ev === 'abort') added++; }, removeEventListener: (ev) => { if (ev === 'abort') removed++; } };
  const digHost = {
    ...digAndPlaceDriverMethods, epoch: 1, data: { blockLoot: { stone: { drops: [{ item: 'cobblestone' }] } } }, rawBlock: () => ({ name: 'stone', stateId: 10, diggable: true }),
    terrain: () => ({ at: () => ({ name: 'stone', stateId: 10, loaded: true, fenced: false, isHazard: false, isWater: false }), isWriteFenced: () => false, surfaceAt: () => 64 }),
    miningChoice: () => ({ ok: true }), approachBlock: async () => ({ ok: true, witness: {} }), ownAirSupply: () => 300, ownOxygenLevel: () => 1, authoritativeCount: () => 0,
    cutBlock: async (_t, _p, _o, _a, _v, opts) => { const f = opts.afterBreak?.(); if (f) await f(); },
    operation: async (_c, fn) => fn({ bot: { entity: { position: { x: 0.5, y: 64, z: 0.5 } }, heldItem: { name: 'iron_pickaxe' }, entities: {}, registry: { blocksByName: { stone: { diggable: true } } } }, signal: fakeSig, guard: () => {} }),
  };
  assert.equal((await digHost.digAt(p(1, 64, 0), { collect: false }, () => {}, {})).status, 'ok');
  assert.equal(added, removed);
});

test('Real wrapper regressions: executeUse/executeBlockUse (#14, W2A-3), executeDrop (#17), executeWindow/ContainerMemory (SF1/SF4/MF-2/V7-A4/A6)', async (t) => {
  const { terrain, setBlock } = createTerrainFixture(63);
  const leverOffId = stateIdFor(terrain, 'lever', { face: 'floor', facing: 'north', powered: false });
  const doubleSlabId = stateIdFor(terrain, 'oak_slab', { type: 'double', waterlogged: false });
  const blocks = new Map([
    ['2,64,2', { name: 'red_bed', stateId: stateIdFor(terrain, 'red_bed', { facing: 'north', part: 'foot' }), properties: { facing: 'north', part: 'foot', occupied: false } }],
    ['2,64,1', { name: 'red_bed', stateId: stateIdFor(terrain, 'red_bed', { facing: 'north', part: 'head' }), properties: { facing: 'north', part: 'head', occupied: false } }],
    ['3,64,2', { name: 'bell', stateId: stateIdFor(terrain, 'bell', { attachment: 'floor', facing: 'north' }), properties: {} }],
    ['4,64,2', { name: 'lever', stateId: leverOffId, properties: { face: 'floor', facing: 'north', powered: false } }],
    ['6,64,2', { name: 'oak_slab', stateId: stateIdFor(terrain, 'oak_slab', { type: 'bottom', waterlogged: false }), properties: { type: 'bottom', waterlogged: false } }],
  ]);
  for (const [ks, v] of blocks) { const [x, y, z] = ks.split(',').map(Number); setBlock(p(x, y, z), v); }
  const slotsMap = new Map([[36, { name: 'oak_slab', count: 4 }]]);
  const useBot = Object.assign(new EventEmitter(), { _client: Object.assign(new EventEmitter(), { write: () => true }), entity: { position: { x: 4.5, y: 64, z: 4.5 }, yaw: 0, pitch: 0, height: 1.8, eyeHeight: 1.62, onGround: true }, game: { dimension: 'the_nether' }, quickBarSlot: 0, heldItem: { name: 'oak_slab', count: 4 }, inventory: { slots: [] }, currentWindow: null, entities: {}, setControlState: () => {}, lookAt: async () => {}, look: async () => {} });
  const useDriver = Object.assign(new EventEmitter(), {
    epoch: 1, data: terrain.data, blockPolicy: new BlockWritePolicy({ requireAuthorizedZones: false }), profile: { name: 'free' },
    session: { bot: useBot, ended: false, slotReceipt: 1, shieldRaised: false, armorSeq: 0, craftingSeq: 0, lastOpenedContainer: null },
    ledger: { seq: 1, craftingSeq: 0, armorSeq: 0, windowGeneration: 0, slots: slotsMap, armorSlots: new Map(), craftingSlots: new Map(), item: (i) => slotsMap.get(i) ?? null },
    rawBlock: (pos) => blocks.get(key(pos)) ?? { name: 'air', stateId: 0, properties: {} }, observedBlock: (pos) => blocks.get(key(pos)) ?? null, blockAt: (pos) => useDriver.rawBlock(pos),
    authoritativeCount: (n) => (n === 'oak_slab' ? 4 : 0), authoritativeInventorySeq: () => 1, authoritativeItems: () => [],
    terrain: () => terrain, geometry: () => new WorldGeometry(terrain), workPose: () => WorldGeometry.pose(useBot.entity),
    workHit: (m, pos, b, o) => new WorldGeometry(terrain).hit(m, WorldGeometry.pose(b.entity), pos, o),
    placeHit: (pos, b, allowSupport, sneak, witness, o) => new WorldGeometry(terrain).ready('place', WorldGeometry.pose(b.entity, { sneak }), pos, { ...o, allowSupport, witness, sneak }),
    aimOnWire: async () => {}, ensureSneak: async () => {}, bedWorks: () => useBot.game.dimension === 'overworld',
    operation: (_c, fn) => fn(deriveOperationContext({ bot: useBot, guard: () => {}, signal: new AbortController().signal, epoch: 1, wait: (pr) => pr, mutationRecord: createMutationRecord() })),
  });
  useDriver.verifier = new PlacementVerifier(useDriver, { timeoutMs: 200 });
  useDriver.actionTxn = new ActionTxnManager({ body: useDriver, placementVerifier: useDriver.verifier, ledger: useDriver.ledger });

  const bedNether = await executeUse(useDriver, { via: 'block', aim: { pos: p(2, 64, 2) } });
  assert.deepEqual([bedNether.status, bedNether.reason, bedNether.dispatch], ['blocked', 'bed_explodes_in_dimension', 'notSent']);
  useBot.game.dimension = 'overworld';
  assert.deepEqual([(await executeUse(useDriver, { via: 'block', aim: { pos: p(3, 64, 2) }, timeoutMs: 25 })).dispatch, useDriver.verifier.isWriteLocked(p(3, 64, 2))], ['sent', false]);
  assert.deepEqual([(await executeUse(useDriver, { via: 'block', aim: { pos: p(4, 64, 2) }, timeoutMs: 35 })).effects, useDriver.verifier.isWriteLocked(p(4, 64, 2))], [FX.UNKNOWN, true]);
  useDriver.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: p(4, 64, 2), state: 'lever', stateId: leverOffId, properties: { powered: false } });
  assert.equal(useDriver.verifier.isWriteLocked(p(4, 64, 2)), false);

  const slabP = executeUse(useDriver, { via: 'block', aim: { pos: p(6, 64, 2), normal: { x: 0, y: 1, z: 0 } }, want: { block: 'oak_slab', props: { type: 'double' } }, timeoutMs: 150 });
  setTimeout(() => useDriver.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: p(6, 64, 2), state: 'oak_slab', stateId: doubleSlabId, properties: { type: 'double', waterlogged: false } }), 10);
  assert.equal((await slabP).effects, FX.CONFIRMED);

  // #14: executeBlockUse watches both bed foot & head and confirms via obs.slept
  let bedSpec = null;
  const origRun = useDriver.actionTxn.run.bind(useDriver.actionTxn);
  useDriver.actionTxn.run = async (spec, sendFn) => { bedSpec = spec; return origRun(spec, async (inp) => { const r = await sendFn(inp); setImmediate(() => useBot.emit('sleep')); return r; }); };
  useBot.entity.position = { x: 2.5, y: 64, z: 3.5 };
  const bedOk = await executeBlockUse(useDriver, deriveOperationContext({ bot: useBot, epoch: 1, signal: new AbortController().signal, guard: () => {}, wait: (pr) => pr, mutationRecord: createMutationRecord() }), {
    args: { via: 'block', aim: { pos: p(2, 64, 2), normal: { x: 0, y: 1, z: 0 }, cursor: { x: 0.5, y: 0.5625, z: 0.5 } }, autoApproach: false },
    want: {}, aim: { pos: p(2, 64, 2), normal: { x: 0, y: 1, z: 0 }, cursor: { x: 0.5, y: 0.5625, z: 0.5 } }, handWire: 0, explicitPosture: false, posture: 'stand', autoApproach: false, approachTimeoutMs: 500,
    terrain, activeSlot: 36, ledgerHeld: null, liveHeld: null, heldName: null, dimension: 'overworld', timeoutMs: 200, authUse: () => null, authWrite: () => null,
  });
  const bedKeys = (bedSpec.watchCells ?? []).map(key);
  assert.ok(bedOk.effects === FX.CONFIRMED && bedKeys.includes('2,64,2') && bedKeys.includes('2,64,1'));

  // #17: executeDrop multi-slot !clickSynced -> FX.UNKNOWN (not partial), aborts slot 2 on slot 1 fail, honors stepAway:false when auto:true
  const runDrop = async (syncResponses, args, fullBag = false) => {
    const clicks = [], navs = [];
    const slots = new Map([[9, { name: 'cobblestone', count: 32 }], [10, { name: 'cobblestone', count: 32 }]]);
    if (fullBag) { for (let i = 11; i <= 44; i++) slots.set(i, { name: 'iron_ingot', count: 64 }); slots.set(10, { name: 'iron_ingot', count: 64 }); }
    let idx = 0;
    const dropBot = Object.assign(new EventEmitter(), { entity: { position: { x: 0.5, y: 64, z: 0.5 }, yaw: 0, pitch: 0, height: 1.8, onGround: true }, inventory: { id: 0, slots: Array(46).fill(null) }, currentWindow: null, entities: {}, clickWindow: async () => {}, lookAt: async () => {}, setControlState: () => {} });
    const s = { bot: dropBot, slotReceipt: 1, excludedDropIds: new Set(), trackedDrops: new Map(), activeWrite: null };
    const drv = Object.assign(new EventEmitter(), {
      epoch: 1, session: s, data: { itemsByName: { cobblestone: { stackSize: 64 }, iron_ingot: { stackSize: 64 } } }, ledger: { slots, windowGeneration: 1, inventoryStateStale: false },
      terrain: () => terrain, authoritativeItems: () => [...slots.entries()].map(([slot, st]) => ({ slot, ...st })),
      authoritativeCount: (n) => [...slots.values()].filter((st) => st?.name === n).reduce((a, b) => a + b.count, 0),
      inventoryReady: async () => true, inventoryWindow: () => ({ player: true, valid: () => true, initialized: () => true, cursor: () => null, slot: (i) => slots.get(i) ?? null }),
      _dispatchRawWindowClick: async (_sc, slotIdx, _b, _m, onSend) => { clicks.push(slotIdx); onSend?.(); s.slotReceipt++; if (slotIdx === 9 || syncResponses[idx] !== false) slots.delete(slotIdx); },
      inventoryEvidence: async () => syncResponses[idx++] ?? true, inventoryWaitMs: (_o, ms) => ms, aimOnWire: async () => {}, lookAt: async () => {}, waitForCondition: async () => true,
      runNavigation: async (...a) => { navs.push(a); return { reached: true }; },
      operation: async (_c, fn) => fn(deriveOperationContext({ bot: dropBot, epoch: 1, signal: new AbortController().signal, guard: () => {}, wait: (pr) => pr, mutationRecord: createMutationRecord() })),
    });
    return { res: await executeDrop(drv, args, {}), clicks, navs };
  };
  const dropA = await runDrop([true, false], { item: 'cobblestone', count: 64, throwAim: { yaw: 0, pitch: 0 }, stepAway: false });
  assert.deepEqual([dropA.res.status, dropA.res.effects, dropA.res.reason, dropA.res.confirmedCount], ['unconfirmed', FX.UNKNOWN, 'discard_unconfirmed', 32]);
  assert.equal((await runDrop([false, true], { item: 'cobblestone', count: 64, throwAim: { yaw: 0, pitch: 0 }, stepAway: false })).clicks.includes(10), false);
  assert.equal((await runDrop([true], { auto: true, stepAway: false }, true)).navs.length, 0);

  // SF1/SF4: inferCraftingResultSlot smithing 1.20.1, shouldInvalidateContainerMemory, window-transport MutationTracker propagation
  assert.deepEqual([inferCraftingResultSlot({ type: 'minecraft:smithing', inventoryStart: 4 }, false), inferCraftingResultSlot({ type: 'minecraft:smithing', inventoryStart: 3 }, false)], [3, 2]);
  assert.deepEqual([
    shouldInvalidateContainerMemory({ prevName: null, prevProps: null, nextName: 'barrel', nextProps: { open: true }, knownType: 'minecraft:generic_9x3' }),
    shouldInvalidateContainerMemory({ prevName: null, prevProps: null, nextName: 'red_shulker_box', nextProps: {}, knownType: 'shulker_box' }),
    shouldInvalidateContainerMemory({ prevName: null, prevProps: null, nextName: 'air', nextProps: {}, knownType: 'generic_9x3' }),
  ], [false, false, true]);

  let syncedOp = null, waits = 0;
  const srcStack = { name: 'stone', count: 4 };
  const parentOp = deriveOperationContext({ bot: { _syncWindow: async () => {}, clickWindow: async () => {}, currentWindow: null, inventory: { id: 0, slots: Array(46).fill(null) } }, epoch: 1, signal: new AbortController().signal, guard: () => {}, wait: (pr) => pr, mutationRecord: createMutationRecord() });
  const moveSlots = new Map([[9, srcStack]]);
  const moveHost = {
    ...windowTransportMethods, epoch: 1, data: { itemsByName: { stone: { stackSize: 64 } } }, session: { bot: parentOp.bot, slotReceipt: 1 }, ledger: { windowGeneration: 1, inventoryStateStale: false },
    withPinnedWindowClick: async (_s, fn) => fn({ blocked: false, sent: true }), inventoryWaitMs: () => 50,
    syncEvidence: async (_w, childOp) => { syncedOp = childOp; childOp._dispatched = true; },
    waitForCondition: async () => { if (++waits >= 2) { moveSlots.set(10, srcStack); moveSlots.delete(9); } return true; },
    track: (pr) => pr, on: () => {}, off: () => {},
  };
  await moveHost.moveInventoryStack({ op: parentOp, player: true, window: { id: 0, slots: Object.assign(Array(46).fill(null), { 9: srcStack }), selectedItem: null }, s: moveHost.session, valid: () => true, initialized: () => true, cursor: () => null, slot: (i) => moveSlots.get(i) ?? null }, 9, 10, 4, srcStack, null);
  assert.ok(syncedOp && parentOp._dispatched === true);

  // Review MF-2 + V7-A4 + V7-A6: executeWindow containerDelta + DaemonCore commitment & container_observed persistence (isolated tmpdir, tracePath: null)
  const dir = makeTempDir(t);
  const fakeDrv = Object.assign(new EventEmitter(), { epoch: 1, setEpoch(e) { this.epoch = e; }, connect: async () => {}, disconnect: async () => {} });
  const adapter = new MineflayerAdapter({ createDriver: () => fakeDrv }); await adapter.connect('local', 1);
  let forwarded = null; adapter.on('container_observed', (pkt) => { forwarded = pkt; });
  fakeDrv.emit('container_observed', { epoch: 1, dimension: 'overworld', pos: p(2, 64, 3), containerType: 'barrel', slots: [{ name: 'iron_ingot', count: 5 }] });
  assert.equal(forwarded?.containerType, 'barrel');

  const body = new FakeBodyAdapter(); await body.connect();
  const core = new DaemonCore({ body, runner: new ScriptRunner({ overrideDir: null }), memoryStore: new MemoryStore({ dir }), tracePath: null, metricsPath: null, ambientChat: false });
  t.after(() => core.close());
  core.state = 'ready'; core.epoch = 1; core.profile = 'local'; body.setEpoch(1);

  const seed = new MemoryStore({ dir }), worldKey = core._activeWorldKey();
  await seed.loadWorld(worldKey); seed.markLandmark({ worldKey, id: 'old_base', name: 'old_base', dimension: 'overworld', pos: p(100, 64, 100) }); await seed.flush();
  body.emit('container_observed', { epoch: 1, dimension: 'overworld', pos: p(2, 64, 3), canonicalPos: p(2, 64, 3), containerType: 'barrel', slots: [{ name: 'iron_ingot', count: 5 }], updatedAt: Date.now() });
  await delay(60); await core.memoryStore.flush();
  const verifyStore = new MemoryStore({ dir }); await verifyStore.loadWorld(worldKey);
  const wg = verifyStore.worldGet({ worldKey });
  assert.ok(wg.landmarks.some((l) => l.id === 'old_base') && wg.containers.some((c) => c.pos.x === 2 && c.items.some((i) => i.name === 'iron_ingot')));

  const owCommit = await core.call('memory', { action: 'commitments', op: 'add', player: 'Alice', role: 'owner', item: 'iron_ingot', count: 4, pos: p(10, 64, 10), dimension: 'overworld', containerKey: 'overworld|10,64,10' });
  const neCommit = await core.call('memory', { action: 'commitments', op: 'add', player: 'Bob', role: 'owner', item: 'iron_ingot', count: 4, pos: p(10, 64, 10), containerKey: 'the_nether|10,64,10' });

  const cWin = { id: 3, type: 'minecraft:generic_9x3', inventoryStart: 27, slots: Array(63).fill(null), selectedItem: null };
  const cSlots = Array(27).fill(null), pSlots = new Map([[9, { name: 'iron_ingot', count: 6, type: 265, itemId: 265 }]]);
  const wDrv = {
    epoch: 1, data: { itemsByName: { iron_ingot: { stackSize: 64 } } },
    ledger: { seq: 1, windowGeneration: 7, inventoryStateStale: false, current: { id: 3, window: cWin, containerSlots: cSlots, cursor: null }, item: (i) => pSlots.get(i) ?? null },
    session: { bot: { currentWindow: cWin, inventory: { id: 0 }, game: { dimension: 'overworld' }, clickWindow: async () => {} }, ended: false, slotReceipt: 1, lastOpenedContainer: { epoch: 1, dimension: 'overworld', pos: p(10, 64, 10), windowId: 3, generation: 7 } },
    inventoryWindow: windowTransportMethods.inventoryWindow, inventoryEvidence: async (_s, pred) => Boolean(pred()), inventoryReady: async () => true,
    operation: async (_c, fn) => fn(deriveOperationContext({ bot: wDrv.session.bot, epoch: 1, signal: new AbortController().signal, guard: () => {}, wait: (pr) => pr, mutationRecord: createMutationRecord() })),
    moveInventoryStack: async (_s, from, to, count, src) => {
      const rem = src.count - count;
      if (from < 27) cSlots[from] = rem > 0 ? { ...src, count: rem } : null; else if (rem > 0) pSlots.set(9 + from - 27, { ...src, count: rem }); else pSlots.delete(9 + from - 27);
      if (to < 27) cSlots[to] = cSlots[to] ? { ...cSlots[to], count: cSlots[to].count + count } : { ...src, count }; else pSlots.set(9 + to - 27, { ...src, count });
      wDrv.session.slotReceipt++;
    },
  };
  cSlots[0] = { name: 'iron_ingot', count: 4, type: 265, itemId: 265 };
  assert.equal((await executeWindow(wDrv, { action: 'move', from: 0, to: 1, count: 4, windowId: 3, generation: 7 }, {})).containerDelta, undefined);
  cSlots[1] = null;
  const winReceipt = await executeWindow(wDrv, { action: 'move', from: 27, to: 0, count: 4, windowId: 3, generation: 7 }, {});
  assert.deepEqual([winReceipt.containerKey, winReceipt.containerDelta], ['overworld|10,64,10', { iron_ingot: 4 }]);

  const origExec = body.execute.bind(body);
  body.execute = async (cap, a, c) => (cap === 'mc.window' ? winReceipt : origExec(cap, a, c));
  assert.equal((await core.call('run_script', { request_id: 'mf2-1', code: 'return await mc.window({ action: "move", from: 27, to: 0, count: 4, windowId: 3, generation: 7 });' })).state, 'ok');
  const commits = (await core.call('memory', { action: 'commitments', op: 'list' })).commitments;
  assert.deepEqual([commits.find((c) => c.id === owCommit.id)?.status, commits.find((c) => c.id === neCommit.id)?.status], ['fulfilled', 'open']);
  const cm = new ContainerMemory();
  cm.recordSnapshot({ epoch: 1, dimension: 'overworld', pos: p(1, 64, 1), containerType: 'barrel', slots: [{ name: 'iron_ingot', count: 3 }] });
  assert.equal(cm.get({ epoch: 1, dimension: 'overworld', pos: p(1, 64, 1) })?.containerType, 'barrel');
  assert.deepEqual([
    shouldInvalidateContainerMemory({ prevName: 'barrel', prevProps: { open: false }, nextName: 'barrel', nextProps: { open: true }, knownType: 'barrel' }),
    shouldInvalidateContainerMemory({ prevName: 'furnace', prevProps: { lit: false }, nextName: 'furnace', nextProps: { lit: true }, knownType: 'furnace' }),
    shouldInvalidateContainerMemory({ prevName: 'chest', prevProps: { type: 'single' }, nextName: 'chest', nextProps: { type: 'left' }, knownType: 'chest' }),
  ], [false, false, true]);
});
