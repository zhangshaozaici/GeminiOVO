import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { EventEmitter } from 'node:events';
import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../dist/contracts/index.js';
import { BlockWritePolicy } from '../../dist/policy/block-write-policy.js';
import {
  PlayerSlots,
  diffSlotSnapshots,
  extractItemDamage,
} from '../../dist/body/inventory/player-slots.js';
import { createRequire } from 'node:module';
import {
  cancelHeldUse,
  computeLookAngles,
  faceNormalToDirection,
  sendArmSwing,
  sendBlockPlace,
  sendPositionLookSync,
  sendUseEntity,
  sendUseItem,
} from '../../dist/body/protocol/input-763.js';
import { PlacementVerifier } from '../../dist/body/placement-verifier.js';
import { ActionTxnManager, createMutationRecord } from '../../dist/body/action-txn.js';
import { estimateConservativeDpsUpperBound, isCreeperImminent } from '../../dist/body/combat/targeting.js';
import { chooseBetterArmor, planTacticalDefense } from '../../dist/body/combat/defense-planner.js';
import { MineflayerFallWater, readDimensionTypes } from '../../dist/body/reflex/mineflayer-fall-water.js';

function createTestBody({ epoch = 1, dimension = 'overworld' } = {}) {
  const blocks = new Map();
  const emitter = new EventEmitter();
  const bot = Object.assign(new EventEmitter(), {
    _client: new EventEmitter(),
    game: { dimension },
    health: 20,
    food: 20,
    foodSaturation: 5,
    currentWindow: null,
  });
  const body = Object.assign(emitter, {
    epoch,
    session: { bot },
    dimension: () => body._dim,
    _dim: dimension,
    rawBlock: (p) => blocks.get(`${p.x},${p.y},${p.z}`) ?? { name: 'air', stateId: 0, properties: {} },
    observedBlock: (p) => blocks.get(`${p.x},${p.y},${p.z}`) ?? null,
    blockAt: (p) => body.rawBlock(p),
    authoritativeCount: (name) => body._ledger.count(name),
    authoritativeInventorySeq: () => body._ledger.seq,
    _ledger: new PlayerSlots(),
    _blocks: blocks,
    nearbyEntities: () => [],
    terrain: () => ({ describe: () => ({ shapes: [[0, 0, 0, 1, 1, 1]] }), data: { entitiesByName: {} } }),
    setEpoch(next) {
      body.epoch = next;
      body.emit('epoch', next);
    },
  });
  return { body, bot, ledger: body._ledger };
}

test('mutation record separates pose/input, confirmed edits, pending fences and rejected sends', async()=>{
  const {body,ledger}=createTestBody();
  const verifier=new PlacementVerifier(body);
  const txn=new ActionTxnManager({body,ledger,placementVerifier:verifier});
  const pos={x:2,y:64,z:1};
  const packet={epoch:1,pos,state:'stone',stateId:1};
  const write={ writeCells:[pos],match:obs=>obs.changedBlocks.some(b=>b.afterState==='stone') };

  const dry=createMutationRecord(), pre=new AbortController();
  dry.markInput(); // The preparatory yaw packet is not a physical mutation.
  dry.recordObservedPose(pos);
  await assert.rejects(txn.run({...write,mutationRecord:dry,signal:pre.signal,beforeSend:()=>pre.abort()},
    ()=>assert.fail('sent after pause')),err=>err.details.dispatch==='notSent');
  assert.deepEqual(dry.summary(),{inputsSent:1,pendingCount:0,confirmedCount:0,rejectedCount:0,
    isDry:true,hasPending:false,hasConfirmed:false,observedPose:pos,edits:{}});
  assert.equal(verifier.isWriteLocked(pos),false);

  const settled=createMutationRecord(), after=new AbortController();
  const receipt=await txn.run({...write,mutationRecord:settled,signal:after.signal},()=>{
    settled.markInput();
    assert.equal(settled.hasPendingMutation(),true);
    body.emit('serverBlock',packet);
    after.abort();
  });
  assert.equal(receipt.effects,FX.CONFIRMED);
  assert.equal(settled.hasConfirmedMutation(),true);
  assert.equal(settled.isDry(),false);
  assert.equal(verifier.hasActiveWriteFence(settled),false);

  const pending=createMutationRecord(), mid=new AbortController();
  const unknown=await txn.run({...write,mutationRecord:pending,signal:mid.signal},()=>{ pending.markInput(); mid.abort(); });
  assert.equal(unknown.effects,FX.UNKNOWN);
  assert.equal(pending.summary().pendingCount,1);
  assert.equal(verifier.hasActiveWriteFence(pending),true);
  body.emit('serverBlock',packet);
  assert.equal(unknown.effects,FX.UNKNOWN,'late reconciliation does not change the published receipt');
  assert.equal(pending.hasConfirmedMutation(),true);
  assert.equal(verifier.hasActiveWriteFence(pending),false);

  const declined=createMutationRecord();
  assert.equal((await txn.run({...write,mutationRecord:declined},()=>false)).dispatch,'notSent');
  assert.equal(declined.summary().rejectedCount,1);
  assert.equal(declined.isDry(),true);
});

test('BlockWritePolicy.checkUse enforces protected core, buffer band, and authorized zones', () => {
  const policy = new BlockWritePolicy({ requireAuthorizedZones: false });
  policy.addProtectedRegion({
    id: 'spawn',
    worldProfile: 'local',
    dimension: 'overworld',
    min: { x: 10, y: 64, z: 10 },
    max: { x: 12, y: 66, z: 12 },
  });

  assert.equal(policy.checkUse({ worldProfile: 'local', dimension: 'overworld', pos: { x: 11, y: 65, z: 11 } }).code, E.PROTECTED_REGION);
  assert.equal(policy.checkUse({ worldProfile: 'local', dimension: 'overworld', pos: { x: 9, y: 64, z: 10 }, bufferRadius: 1 }).code, E.PROTECTED_REGION);
  assert.equal(policy.checkUse({ worldProfile: 'local', dimension: 'overworld', pos: { x: 9, y: 64, z: 10 }, bufferRadius: 0 }).allowed, true);
  assert.equal(policy.checkUse({ worldProfile: 'local', dimension: 'overworld', pos: { x: 8, y: 64, z: 10 }, bufferRadius: 1 }).allowed, true);
  assert.throws(() => policy.assertUse({ worldProfile: 'local', dimension: 'overworld', pos: { x: 13, y: 64, z: 12 } }), { code: E.PROTECTED_REGION });

  const zoned = new BlockWritePolicy({ requireAuthorizedZones: true });
  assert.equal(zoned.checkUse({ worldProfile: 'local', dimension: 'overworld', pos: { x: 0, y: 64, z: 0 } }).code, E.POLICY_DENIED);
  zoned.addAuthorizedZone({
    id: 'work',
    worldProfile: 'local',
    dimension: 'overworld',
    min: { x: 0, y: 64, z: 0 },
    max: { x: 4, y: 68, z: 4 },
    allowDig: false,
    allowPlace: true,
  });
  assert.equal(zoned.checkUse({ worldProfile: 'local', dimension: 'overworld', pos: { x: 2, y: 65, z: 2 } }).allowed, true);
  assert.equal(zoned.checkUse({ worldProfile: 'local', dimension: 'overworld', pos: { x: 5, y: 65, z: 2 } }).code, E.POLICY_DENIED);
});

test('PlayerSlots tracks 0..4 crafting slots, present_unknown items, window properties, and Damage diffs', () => {
  const ledger = new PlayerSlots();
  const bot = {
    registry: {
      items: {
        1: { name: 'stone' },
        10: { name: 'bucket' },
        11: { name: 'water_bucket' },
        20: { name: 'flint_and_steel' },
      },
    },
  };

  // Unknown itemId is kept as present_unknown without polluting count/totals.
  ledger.apply(bot, { windowId: 0, slot: 36, item: { present: true, itemId: 777777, itemCount: 2 } }, false);
  assert.equal(ledger.item(36)?.state, 'present_unknown');
  assert.equal(ledger.item(36)?.itemId, 777777);
  assert.equal(ledger.count('stone'), 0);
  assert.deepEqual({ ...ledger.totals() }, {});

  // Player 2x2 crafting slots 0..4 isolated from storage counts and inventorySeq.
  const invSeqBefore = ledger.seq;
  const resCraft = ledger.apply(bot, { windowId: 0, slot: 1, item: { present: true, itemId: 1, itemCount: 4 } }, false);
  assert.equal(resCraft.crafting, true);
  assert.equal(ledger.seq, invSeqBefore);
  assert.equal(ledger.item(1)?.name, 'stone');
  assert.equal(ledger.count('stone'), 0);
  assert.equal(ledger.snapshotSlots({ includeCrafting: true }).get(1)?.count, 4);

  // Window property recording per active window generation.
  ledger.open(9);
  assert.equal(ledger.setWindowProperty(9, 2, 145), true);
  assert.equal(ledger.setWindowProperty(8, 2, 999), false);
  assert.equal(ledger.current.properties.get(2), 145);

  // Diff 1: Block placement -1
  ledger.apply(bot, { windowId: 0, slot: 36, item: { present: true, itemId: 1, itemCount: 16 } }, false);
  const b1 = ledger.snapshotSlots();
  ledger.apply(bot, { windowId: 0, slot: 36, item: { present: true, itemId: 1, itemCount: 15 } }, false);
  const d1 = diffSlotSnapshots(b1, ledger.snapshotSlots());
  assert.equal(d1.length, 1);
  assert.equal(d1[0].countDelta, -1);
  assert.equal(d1[0].transformed, false);

  // Diff 2: Single bucket -> water_bucket
  ledger.apply(bot, { windowId: 0, slot: 36, item: { present: true, itemId: 10, itemCount: 1 } }, false);
  const b2 = ledger.snapshotSlots();
  ledger.apply(bot, { windowId: 0, slot: 36, item: { present: true, itemId: 11, itemCount: 1 } }, false);
  const d2 = diffSlotSnapshots(b2, ledger.snapshotSlots());
  assert.equal(d2[0].transformed, true);
  assert.equal(d2[0].before.name, 'bucket');
  assert.equal(d2[0].after.name, 'water_bucket');

  // Diff 3: Stacked buckets 3 -> 2 + new water_bucket at slot 37
  ledger.apply(bot, { windowId: 0, slot: 36, item: { present: true, itemId: 10, itemCount: 3 } }, false);
  const b3 = ledger.snapshotSlots();
  ledger.apply(bot, { windowId: 0, slot: 36, item: { present: true, itemId: 10, itemCount: 2 } }, false);
  ledger.apply(bot, { windowId: 0, slot: 37, item: { present: true, itemId: 11, itemCount: 1 } }, false);
  const d3 = diffSlotSnapshots(b3, ledger.snapshotSlots());
  assert.equal(d3.length, 2);
  assert.equal(d3[0].countDelta, -1);
  assert.equal(d3[1].slot, 37);
  assert.equal(d3[1].after.name, 'water_bucket');

  // Diff 4: Flint & steel Damage +1 and final break
  assert.equal(extractItemDamage({ type: 'compound', value: { Damage: { type: 'int', value: 7 } } }), 7);
  ledger.apply(
    bot,
    { windowId: 0, slot: 36, item: { present: true, itemId: 20, itemCount: 1, nbtData: { Damage: 63 } } },
    false
  );
  const b4 = ledger.snapshotSlots();
  ledger.apply(
    bot,
    { windowId: 0, slot: 36, item: { present: true, itemId: 20, itemCount: 1, nbtData: { Damage: 64 } } },
    false
  );
  const d4 = diffSlotSnapshots(b4, ledger.snapshotSlots());
  assert.equal(d4.length, 1);
  assert.equal(d4[0].damageDelta, 1);
  assert.equal(d4[0].transformed, false);

  const b5 = ledger.snapshotSlots();
  ledger.apply(bot, { windowId: 0, slot: 36, item: { present: false } }, false);
  const d5 = diffSlotSnapshots(b5, ledger.snapshotSlots());
  assert.equal(d5[0].after, null);
  assert.equal(d5[0].countDelta, -1);
  assert.equal(d5[0].transformed, true);
});

test('input-763 encodes directions, syncs look before use_item, forwards sneaking entity hand, and cancels bow without firing', () => {
  assert.deepEqual(
    [
      { x: 0, y: -1, z: 0 },
      { x: 0, y: 1, z: 0 },
      { x: 0, y: 0, z: -1 },
      { x: 0, y: 0, z: 1 },
      { x: -1, y: 0, z: 0 },
      { x: 1, y: 0, z: 0 },
    ].map(faceNormalToDirection),
    [0, 1, 2, 3, 4, 5]
  );

  const writes = [];
  let deactivated = false;
  let swappedTo = null;
  const bot = {
    entity: { position: { x: 0.5, y: 64, z: 0.5 }, yaw: 0, pitch: 0, onGround: true, eyeHeight: 1.62 },
    quickBarSlot: 2,
    usingHeldItem: false,
    _client: { write: (type, data) => writes.push({ type, data }) },
    activateItem(offHand) {
      bot.usingHeldItem = true;
      writes.push({ type: 'use_item', data: { hand: offHand ? 1 : 0 } });
    },
    deactivateItem() {
      deactivated = true;
    },
    setQuickBarSlot(slot) {
      swappedTo = slot;
    },
  };

  const { yaw, pitch } = computeLookAngles({ x: 0.5, y: 65.62, z: 0.5 }, { x: 2.5, y: 63.88, z: 0.5 });
  sendPositionLookSync(bot, { yaw, pitch, onGround: true });
  sendUseItem(bot, { hand: 0, instant: true });
  assert.deepEqual(writes.map((w) => w.type), ['position_look', 'use_item']);
  assert.equal(bot.usingHeldItem, false);

  sendBlockPlace(bot, { pos: { x: 1, y: 64, z: 2 }, normal: { x: 0, y: 1, z: 0 }, hand: 1 });
  assert.equal(writes.at(-1).type, 'block_place');
  assert.equal(writes.at(-1).data.direction, 1);
  assert.equal(writes.at(-1).data.hand, 1);

  sendUseEntity(bot, { id: 88 }, { hand: 1, sneaking: true });
  assert.equal(writes.at(-1).type, 'use_entity');
  assert.deepEqual({ hand: writes.at(-1).data.hand, sneaking: writes.at(-1).data.sneaking }, { hand: 1, sneaking: true });

  assert.equal(cancelHeldUse(bot, { isBow: true }), true);
  assert.equal(swappedTo, 3);
  assert.equal(deactivated, false);
});

test('ActionTxnManager handles sync early packets, out-of-order convergence, rollback invalidation, stale scopes, shared fences, aborts, and open windows', async () => {
  const { body, bot, ledger } = createTestBody();
  const verifier = new PlacementVerifier(body, { timeoutMs: 200 });
  const txn = new ActionTxnManager({ body, placementVerifier: verifier, ledger, defaultTimeoutMs: 120, settleMs: 60 });
  const cellA = { x: 2, y: 64, z: 2 };
  const botReg = { registry: { items: { 1: { name: 'stone' }, 2: { name: 'bucket' }, 3: { name: 'water_bucket' } } } };

  // 1. Synchronous early arrival during send()
  const r1 = await txn.run(
    {
      writeCells: [cellA],
      match: (obs) => obs.changedBlocks.some((b) => b.pos.x === 2 && b.afterState === 'water'),
    },
    () => {
      body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: cellA, state: 'water', stateId: 5, properties: { level: 0 } });
    }
  );
  assert.equal(r1.effects, FX.CONFIRMED);
  assert.equal(verifier.isWriteLocked(cellA), false);

  // 2. Out-of-order slot then block + stale epoch/dimension ignored + rollback invalidation
  ledger.apply(botReg, { windowId: 0, slot: 36, item: { present: true, itemId: 2, itemCount: 1 } }, false);
  const r2Promise = txn.run(
    {
      writeCells: [cellA],
      match: (obs) =>
        obs.changedBlocks.some((b) => b.afterState === 'water') &&
        obs.changedSlots.some((s) => s.after?.name === 'water_bucket'),
      timeoutMs: 250,
    },
    () => {
      // Wrong epoch & dimension must be ignored.
      body.emit('serverBlock', { epoch: 99, dimension: 'overworld', pos: cellA, state: 'water', properties: {} });
      body.emit('serverBlock', { epoch: 1, dimension: 'the_nether', pos: cellA, state: 'water', properties: {} });
      // Slot changes first.
      ledger.apply(botReg, { windowId: 0, slot: 36, item: { present: true, itemId: 3, itemCount: 1 } }, false);
      body.emit('inventoryReceipt', { epoch: 1, seq: ledger.seq });
    }
  );
  setTimeout(() => {
    // Rollback to air first, then real water packet.
    body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: cellA, state: 'water', properties: {} });
  }, 20);
  const r2 = await r2Promise;
  assert.equal(r2.effects, FX.CONFIRMED);

  // Rollback back to air before confirmation settles must invalidate early match.
  const cellRollback = { x: 3, y: 64, z: 3 };
  const rRollback = await txn.run(
    {
      writeCells: [cellRollback],
      match: (obs) => obs.changedBlocks.some((b) => b.pos.x === 3 && b.afterState === 'fire'),
      timeoutMs: 80,
    },
    () => {
      body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: cellRollback, state: 'fire', properties: {} });
      body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: cellRollback, state: 'air', properties: {} });
    }
  );
  assert.equal(rRollback.effects, FX.UNKNOWN);
  assert.equal(verifier.isWriteLocked(cellRollback), true);
  verifier.releaseExternalWrite(
    // Verify releasing via late matching block packet frees the cell cleanly without mutating rRollback.
    null
  );
  body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: cellRollback, state: 'fire', stateId: 9, properties: {} });
  assert.equal(verifier.isWriteLocked(cellRollback), false);
  assert.equal(rRollback.effects, FX.UNKNOWN);

  // 3. Shared fence: ActionTxn timeout locks cell; PlacementVerifier & ActionTxn reject overlapping writes; late receipt unlocks.
  const cellFence = { x: 5, y: 64, z: 5 };
  const timedOut = await txn.run(
    {
      writeCells: [cellFence],
      match: (obs) => obs.changedBlocks.some((b) => b.pos.x === 5 && b.afterState === 'obsidian'),
      timeoutMs: 40,
    },
    () => {}
  );
  assert.equal(timedOut.effects, FX.UNKNOWN);
  assert.equal(timedOut.fencedCells.length, 1);
  assert.equal(verifier.isWriteLocked(cellFence), true);

  await assert.rejects(
    verifier.place({ epoch: 1, pos: cellFence, expectedState: 'stone', before: 1 }, () => {}),
    (err) => err?.details?.reason === 'write_fence' && err?.details?.dispatch === 'notSent'
  );
  await assert.rejects(
    txn.run({ writeCells: [cellFence], match: () => true }, () => {}),
    (err) => err?.details?.reason === 'write_fence' && err?.details?.dispatch === 'notSent'
  );

  // Late packet unlocks without revising original timedOut object.
  body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: cellFence, state: 'obsidian', stateId: 49, properties: {} });
  assert.equal(verifier.isWriteLocked(cellFence), false);
  assert.equal(timedOut.effects, FX.UNKNOWN);

  // 4. Pre-send abort throws notSent & leaves fence clear; post-send abort holds fence & returns unknown.
  const cellPreAbort = { x: 7, y: 64, z: 7 };
  const preC = new AbortController();
  preC.abort(new ContractError(E.INTERRUPTED, 'stopped'));
  await assert.rejects(
    txn.run({ writeCells: [cellPreAbort], signal: preC.signal }, () => assert.fail('must not send')),
    (err) => err?.details?.dispatch === 'notSent'
  );
  assert.equal(verifier.isWriteLocked(cellPreAbort), false);

  const cellPostAbort = { x: 8, y: 64, z: 8 };
  const postC = new AbortController();
  const postRes = await txn.run(
    { writeCells: [cellPostAbort], signal: postC.signal, match: () => false, timeoutMs: 200 },
    () => postC.abort()
  );
  assert.equal(postRes.dispatch, 'sent');
  assert.equal(postRes.effects, FX.UNKNOWN);
  assert.equal(verifier.isWriteLocked(cellPostAbort), true);

  // 5. Window open captures windowOpened and does not close window.
  let closed = false;
  const openRes = await txn.run(
    { match: (obs) => Boolean(obs.windowOpened), timeoutMs: 120 },
    () => {
      const win = { id: 12, type: 'minecraft:generic_9x3', title: 'Chest', slots: Array(63).fill(null), close: () => { closed = true; } };
      bot._client.emit('open_window', { windowId: 12, inventoryType: 2, windowTitle: 'Chest' });
      ledger.open(12);
      bot.currentWindow = win;
      bot.emit('windowOpen', win);
    }
  );
  assert.equal(openRes.effects, FX.CONFIRMED);
  assert.equal(openRes.observed.windowOpened.id, 12);
  assert.equal(closed, false);
});

test('ActionTxnManager keeps trackAllBlocks false by default, ignores no-ops, and handles send_declined', async () => {
  const { body } = createTestBody();
  const verifier = new PlacementVerifier(body, { timeoutMs: 200 });
  const txn = new ActionTxnManager({ body, placementVerifier: verifier, defaultTimeoutMs: 60, settleMs: 40 });
  const cellA = { x: 4, y: 64, z: 4 };
  const unrelated = { x: 9, y: 64, z: 9 };

  // 1. Empty writeCells + watchCells keeps trackAllBlocks=false -> unrelated serverBlock does NOT confirm or settle.
  const unmatchedEmpty = await txn.run(
    { writeCells: [], watchCells: [], timeoutMs: 50, settleMs: 40 },
    () => {
      body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: unrelated, state: 'stone', stateId: 1, properties: {} });
    }
  );
  assert.equal(unmatchedEmpty.effects, FX.UNKNOWN);
  assert.equal(unmatchedEmpty.reason, 'missing_server_receipt');
  assert.deepEqual(unmatchedEmpty.observed.changedBlocks, []);

  // Explicit trackAllBlocks: true DOES capture that same packet.
  const explicitAll = await txn.run(
    { writeCells: [], watchCells: [], trackAllBlocks: true, match: (obs) => obs.changedBlocks.length === 1, timeoutMs: 80 },
    () => {
      body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: unrelated, state: 'stone', stateId: 1, properties: {} });
    }
  );
  assert.equal(explicitAll.effects, FX.CONFIRMED);
  assert.equal(explicitAll.observed.changedBlocks.length, 1);

  // 2. No-op serverBlock matching prior block state & properties is ignored (and reverts discard transient deltas).
  body._blocks.set('4,64,4', { name: 'oak_stairs', stateId: 100, properties: { facing: 'north', waterlogged: false } });
  const noOpRes = await txn.run(
    { writeCells: [cellA], timeoutMs: 50, settleMs: 40 },
    () => {
      body.emit('serverBlock', {
        epoch: 1,
        dimension: 'overworld',
        pos: cellA,
        state: 'oak_stairs',
        stateId: 100,
        properties: { facing: 'north', waterlogged: false },
      });
    }
  );
  assert.equal(noOpRes.effects, FX.UNKNOWN);
  assert.deepEqual(noOpRes.observed.changedBlocks, []);
  body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: cellA, state: 'air', stateId: 0, properties: {} });
  assert.equal(verifier.isWriteLocked(cellA), false);

  // 3. send() returning false returns { dispatch: 'notSent', reason: 'send_declined' } without confirming or fencing.
  const declined = await txn.run(
    { writeCells: [cellA], match: () => true },
    () => false
  );
  assert.equal(declined.dispatch, 'notSent');
  assert.equal(declined.reason, 'send_declined');
  assert.equal(declined.goalMet, false);
  assert.deepEqual(declined.fencedCells, []);
  assert.equal(verifier.isWriteLocked(cellA), false);
});

test('ActionTxnManager captures baseline after async beforeSend, filters serverInventory epoch, and reacts to serverEquipment', async () => {
  const { body, bot, ledger } = createTestBody();
  const verifier = new PlacementVerifier(body, { timeoutMs: 250 });
  const txn = new ActionTxnManager({ body, placementVerifier: verifier, ledger, defaultTimeoutMs: 250, settleMs: 40 });
  const botReg = {
    registry: {
      items: {
        1: { name: 'stone' },
        2: { name: 'iron_helmet' },
        3: { name: 'cooked_beef' },
      },
    },
  };
  const cellB = { x: 6, y: 64, z: 6 };
  body._blocks.set('6,64,6', { name: 'air', stateId: 0, properties: {} });
  ledger.apply(botReg, { windowId: 0, slot: 36, item: { present: true, itemId: 3, itemCount: 4 } }, false);
  bot.food = 10;

  // 1. Async beforeSend mutates block, inventory, and food before dispatch -> baseline captured AFTER beforeSend.
  const baselineRes = await txn.run(
    {
      writeCells: [cellB],
      trackVitals: true,
      timeoutMs: 250,
      match: (obs) =>
        obs.changedBlocks.some((b) => b.pos.x === 6 && b.beforeState === 'cobblestone' && b.afterState === 'glass') &&
        obs.changedSlots.some((s) => s.slot === 36 && s.before?.count === 3 && s.after?.count === 2) &&
        obs.vitalsDelta?.foodBefore === 12 &&
        obs.vitalsDelta?.foodAfter === 20,
      beforeSend: async () => {
        await delay(10);
        body._blocks.set('6,64,6', { name: 'cobblestone', stateId: 4, properties: {} });
        ledger.apply(botReg, { windowId: 0, slot: 36, item: { present: true, itemId: 3, itemCount: 3 } }, false);
        bot.food = 12;
      },
    },
    () => {
      // Echo of post-beforeSend state must be ignored as no-op!
      body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: cellB, state: 'cobblestone', stateId: 4, properties: {} });
      body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: cellB, state: 'glass', stateId: 20, properties: {} });
      ledger.apply(botReg, { windowId: 0, slot: 36, item: { present: true, itemId: 3, itemCount: 2 } }, false);
      body.emit('serverInventory', { epoch: 1, dimension: 'overworld', seq: ledger.seq });
      bot.food = 20;
      bot.emit('health');
    }
  );
  assert.equal(baselineRes.effects, FX.CONFIRMED);
  assert.equal(baselineRes.observed.changedBlocks.length, 1);
  assert.equal(baselineRes.observed.changedSlots.length, 1);

  // 2. onServerInventory filters mismatched epoch/dimension; matching epoch settles immediately.
  let settledByWrongEpoch = false;
  const epochFilterPromise = txn.run(
    {
      timeoutMs: 250,
      match: (obs) => obs.changedSlots.some((s) => s.slot === 36 && s.after?.count === 1),
    },
    () => {
      ledger.apply(botReg, { windowId: 0, slot: 36, item: { present: true, itemId: 3, itemCount: 1 } }, false);
      body.emit('serverInventory', { epoch: 99, dimension: 'overworld', seq: ledger.seq });
      body.emit('serverInventory', { epoch: 1, dimension: 'the_nether', seq: ledger.seq });
    }
  ).then((res) => {
    settledByWrongEpoch = true;
    return res;
  });

  await delay(30);
  assert.equal(settledByWrongEpoch, false);
  body.emit('serverInventory', { epoch: 1, dimension: 'overworld', seq: ledger.seq });
  const epochFilterRes = await epochFilterPromise;
  assert.equal(epochFilterRes.effects, FX.CONFIRMED);
  assert.equal(epochFilterRes.observed.changedSlots[0].after.count, 1);

  // 3. serverEquipment triggers inventory diff capture for armor slot updates.
  const equipRes = await txn.run(
    {
      timeoutMs: 200,
      match: (obs) => obs.changedSlots.some((s) => s.slot === 5 && s.after?.name === 'iron_helmet'),
    },
    () => {
      ledger.apply(botReg, { windowId: 0, slot: 5, item: { present: true, itemId: 2, itemCount: 1 } }, false);
      body.emit('serverEquipment', { epoch: 1, seq: ledger.armorSeq });
    }
  );
  assert.equal(equipRes.effects, FX.CONFIRMED);
  assert.equal(equipRes.observed.changedSlots[0].slot, 5);
});

test('ActionTxnManager unlocks delayed fences for both !matchFn block change and matchFn post-timeout inventory', async () => {
  const { body, ledger } = createTestBody();
  const verifier = new PlacementVerifier(body, { timeoutMs: 200 });
  const txn = new ActionTxnManager({ body, placementVerifier: verifier, ledger, defaultTimeoutMs: 40, settleMs: 30 });
  const botReg = { registry: { items: { 2: { name: 'bucket' }, 3: { name: 'water_bucket' } } } };

  // (a) !matchFn write fence stays locked on no-op serverBlock and releases on delayed non-no-op serverBlock.
  const cellOpen = { x: 11, y: 64, z: 11 };
  body._blocks.set('11,64,11', { name: 'stone', stateId: 1, properties: {} });
  const openTimeout = await txn.run({ writeCells: [cellOpen], settleMs: 30 }, () => {});
  assert.equal(openTimeout.effects, FX.UNKNOWN);
  assert.equal(verifier.isWriteLocked(cellOpen), true);

  // Matching prior state (no-op) must keep fence locked.
  body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: cellOpen, state: 'stone', stateId: 1, properties: {} });
  assert.equal(verifier.isWriteLocked(cellOpen), true);

  // Delayed non-no-op block change unlocks !matchFn fence.
  body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: cellOpen, state: 'cobblestone', stateId: 4, properties: {} });
  assert.equal(verifier.isWriteLocked(cellOpen), false);

  // (b) matchFn write fence receives serverBlock BEFORE timeout and inventory receipt AFTER timeout (onLateInventory).
  const cellFluid = { x: 12, y: 64, z: 12 };
  body._blocks.set('12,64,12', { name: 'water', stateId: 34, properties: { level: 0 } });
  ledger.apply(botReg, { windowId: 0, slot: 36, item: { present: true, itemId: 2, itemCount: 1 } }, false);

  const fluidTimeout = await txn.run(
    {
      writeCells: [cellFluid],
      timeoutMs: 40,
      match: (obs) =>
        obs.changedBlocks.some((b) => b.pos.x === 12 && b.afterState === 'air') &&
        obs.changedSlots.some((s) => s.slot === 36 && s.after?.name === 'water_bucket'),
    },
    () => {
      // Block arrives before timeout, slot receipt does not.
      body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: cellFluid, state: 'air', stateId: 0, properties: {} });
    }
  );
  assert.equal(fluidTimeout.effects, FX.UNKNOWN);
  assert.deepEqual(fluidTimeout.missingEvidence, ['missing_server_receipt']);
  assert.equal(verifier.isWriteLocked(cellFluid), true);

  // Wrong-dimension or wrong-epoch late inventory must NOT unlock.
  ledger.apply(botReg, { windowId: 0, slot: 36, item: { present: true, itemId: 3, itemCount: 1 } }, false);
  body.emit('serverInventory', { epoch: 99, dimension: 'overworld', seq: ledger.seq });
  body.emit('serverInventory', { epoch: 1, dimension: 'the_nether', seq: ledger.seq });
  assert.equal(verifier.isWriteLocked(cellFluid), true);

  // Valid late inventory receipt combines with pre-timeout serverBlock via ensureLateBlocksSeeded & unlocks fence.
  body.emit('serverInventory', { epoch: 1, dimension: 'overworld', seq: ledger.seq });
  assert.equal(verifier.isWriteLocked(cellFluid), false);
  assert.equal(fluidTimeout.effects, FX.UNKNOWN);
});

test('ActionTxnManager claims late inventory tokens exclusively, supports late-inventory-before-block, and fences unmatched !matchFn slot diffs', async () => {
  const { body, ledger } = createTestBody();
  const verifier = new PlacementVerifier(body, { timeoutMs: 200 });
  const txn = new ActionTxnManager({ body, placementVerifier: verifier, ledger, defaultTimeoutMs: 40, settleMs: 30 });
  const botReg = { registry: { items: { 4: { name: 'cobblestone' }, 5: { name: 'dirt' } } } };

  // 1. Exclusive late inventory claiming across two held cobble placements
  const pos1 = { x: 1, y: 64, z: 1 };
  const pos2 = { x: 2, y: 64, z: 1 };
  body._blocks.set('1,64,1', { name: 'air', stateId: 0, properties: {} });
  body._blocks.set('2,64,1', { name: 'air', stateId: 0, properties: {} });
  ledger.apply(botReg, { windowId: 0, slot: 36, item: { present: true, itemId: 4, itemCount: 5 } }, false);

  const cobbleMatch = (pos) => (obs) =>
    obs.changedBlocks.some((b) => b.pos.x === pos.x && b.pos.z === pos.z && b.afterState === 'cobblestone') &&
    obs.changedSlots.some((s) => s.slot === 36 && s.before?.name === 'cobblestone' && s.countDelta === -1);

  const t1 = await txn.run(
    { writeCells: [pos1], watchSlots: [36], timeoutMs: 40, match: cobbleMatch(pos1) },
    () => {
      body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: pos1, state: 'cobblestone', stateId: 4, properties: {} });
    }
  );
  const t2 = await txn.run(
    { writeCells: [pos2], watchSlots: [36], timeoutMs: 40, match: cobbleMatch(pos2) },
    () => {
      body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: pos2, state: 'cobblestone', stateId: 4, properties: {} });
    }
  );
  assert.equal(t1.effects, FX.UNKNOWN);
  assert.equal(t2.effects, FX.UNKNOWN);
  assert.equal(verifier.uncertainCells.has('1,64,1'), true);
  assert.equal(verifier.uncertainCells.has('2,64,1'), true);

  // First -1 debit unlocks ONLY txn #1; txn #2 stays fenced.
  ledger.apply(botReg, { windowId: 0, slot: 36, item: { present: true, itemId: 4, itemCount: 4 } }, false);
  body.emit('serverInventory', { epoch: 1, dimension: 'overworld', seq: ledger.seq });
  assert.equal(verifier.uncertainCells.has('1,64,1'), false);
  assert.equal(verifier.uncertainCells.has('2,64,1'), true);

  // Second -1 debit unlocks txn #2 as well.
  ledger.apply(botReg, { windowId: 0, slot: 36, item: { present: true, itemId: 4, itemCount: 3 } }, false);
  body.emit('serverInventory', { epoch: 1, dimension: 'overworld', seq: ledger.seq });
  assert.equal(verifier.uncertainCells.has('2,64,1'), false);

  // 2. Late-inventory-before-late-block unlocks cleanly and consumes the -1 token.
  const pos3 = { x: 3, y: 64, z: 1 };
  const pos4 = { x: 4, y: 64, z: 1 };
  body._blocks.set('3,64,1', { name: 'air', stateId: 0, properties: {} });
  body._blocks.set('4,64,1', { name: 'air', stateId: 0, properties: {} });
  const t3 = await txn.run({ writeCells: [pos3], watchSlots: [36], timeoutMs: 40, match: cobbleMatch(pos3) }, () => {});
  const t4 = await txn.run({ writeCells: [pos4], watchSlots: [36], timeoutMs: 40, match: cobbleMatch(pos4) }, () => {});
  assert.equal(t3.effects, FX.UNKNOWN);
  assert.equal(t4.effects, FX.UNKNOWN);
  assert.equal(verifier.uncertainCells.has('3,64,1'), true);
  assert.equal(verifier.uncertainCells.has('4,64,1'), true);

  // Late -1 debit arrives before any block packet.
  ledger.apply(botReg, { windowId: 0, slot: 36, item: { present: true, itemId: 4, itemCount: 2 } }, false);
  body.emit('serverInventory', { epoch: 1, dimension: 'overworld', seq: ledger.seq });
  assert.equal(verifier.uncertainCells.has('3,64,1'), true);
  assert.equal(verifier.uncertainCells.has('4,64,1'), true);

  // Late block packet for pos3 consumes the -1 token and unlocks pos3; pos4 cannot reuse that token.
  body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: pos3, state: 'cobblestone', stateId: 4, properties: {} });
  assert.equal(verifier.uncertainCells.has('3,64,1'), false);
  body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: pos4, state: 'cobblestone', stateId: 4, properties: {} });
  assert.equal(verifier.uncertainCells.has('4,64,1'), true);

  // Fresh -1 debit now releases pos4.
  ledger.apply(botReg, { windowId: 0, slot: 36, item: { present: true, itemId: 4, itemCount: 1 } }, false);
  body.emit('serverInventory', { epoch: 1, dimension: 'overworld', seq: ledger.seq });
  assert.equal(verifier.uncertainCells.has('4,64,1'), false);

  // 3. Open (no-match) path with writeCells keeps fence held on inventory-only diffs even when watchSlots matches;
  //    inventory-only txns (writeCells: []) with matching watchSlots confirm cleanly.
  const posOpenUnwatched = { x: 5, y: 64, z: 1 };
  ledger.apply(botReg, { windowId: 0, slot: 37, item: { present: true, itemId: 5, itemCount: 1 } }, false);
  const openUnwatched = await txn.run(
    { writeCells: [posOpenUnwatched], settleMs: 30 },
    () => {
      ledger.apply(botReg, { windowId: 0, slot: 37, item: { present: true, itemId: 5, itemCount: 2 } }, false);
      body.emit('serverInventory', { epoch: 1, dimension: 'overworld', seq: ledger.seq });
    }
  );
  assert.equal(openUnwatched.effects, FX.UNKNOWN);
  assert.equal(openUnwatched.reason, 'missing_server_receipt');
  assert.equal(verifier.uncertainCells.has('5,64,1'), true);

  const posOpenWatched = { x: 6, y: 64, z: 1 };
  const openWatched = await txn.run(
    { writeCells: [posOpenWatched], watchSlots: [37], settleMs: 30 },
    () => {
      ledger.apply(botReg, { windowId: 0, slot: 37, item: { present: true, itemId: 5, itemCount: 3 } }, false);
      body.emit('serverInventory', { epoch: 1, dimension: 'overworld', seq: ledger.seq });
    }
  );
  assert.equal(openWatched.effects, FX.UNKNOWN);
  assert.equal(openWatched.reason, 'missing_server_receipt');
  assert.equal(openWatched.goalMet, false);
  assert.equal(verifier.isWriteLocked(posOpenWatched), true);

  const invOnlyWatched = await txn.run(
    { writeCells: [], watchSlots: [37], settleMs: 30 },
    () => {
      ledger.apply(botReg, { windowId: 0, slot: 37, item: { present: true, itemId: 5, itemCount: 4 } }, false);
      body.emit('serverInventory', { epoch: 1, dimension: 'overworld', seq: ledger.seq });
    }
  );
  assert.equal(invOnlyWatched.effects, FX.CONFIRMED);
  assert.equal(invOnlyWatched.goalMet, null);
  assert.equal(invOnlyWatched.observed.changedSlots.some((s) => s.slot === 37 && s.countDelta === 1), true);
});

test('ActionTxnManager prevents active and late placement writes from reusing a single slot debit (Codex #1)', async () => {
  const { body, ledger } = createTestBody();
  const verifier = new PlacementVerifier(body, { timeoutMs: 200 });
  const txn = new ActionTxnManager({ body, placementVerifier: verifier, ledger, defaultTimeoutMs: 40, settleMs: 30 });
  const botReg = { registry: { items: { 4: { name: 'cobblestone' } } } };

  const posA = { x: 1, y: 64, z: 2 };
  const posB = { x: 2, y: 64, z: 2 };
  body._blocks.set('1,64,2', { name: 'air', stateId: 0, properties: {} });
  body._blocks.set('2,64,2', { name: 'air', stateId: 0, properties: {} });
  ledger.apply(botReg, { windowId: 0, slot: 36, item: { present: true, itemId: 4, itemCount: 5 } }, false);

  const cobbleMatch = (pos) => (obs) =>
    obs.changedBlocks.some((b) => b.pos.x === pos.x && b.pos.y === pos.y && b.pos.z === pos.z && b.afterState === 'cobblestone') &&
    obs.changedSlots.some((s) => s.slot === 36 && s.before?.name === 'cobblestone' && s.countDelta === -1);

  // Placement A gets serverBlock A and times out (fence A held in verifier.uncertainCells).
  const resA = await txn.run(
    { writeCells: [posA], watchSlots: [36], timeoutMs: 40, match: cobbleMatch(posA) },
    () => {
      body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: posA, state: 'cobblestone', stateId: 4, properties: {} });
    }
  );
  assert.equal(resA.effects, FX.UNKNOWN);
  assert.equal(verifier.uncertainCells.has('1,64,2'), true);
  assert.equal(verifier.isWriteLocked(posA), true);

  // Placement B gets serverBlock B and the ONLY -1 slot 36 debit.
  // Fence A consumes that debit and releases; B cannot reuse the same -1 token.
  const resB = await txn.run(
    { writeCells: [posB], watchSlots: [36], timeoutMs: 50, match: cobbleMatch(posB) },
    () => {
      body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: posB, state: 'cobblestone', stateId: 4, properties: {} });
      ledger.apply(botReg, { windowId: 0, slot: 36, item: { present: true, itemId: 4, itemCount: 4 } }, false);
      body.emit('serverInventory', { epoch: 1, dimension: 'overworld', seq: ledger.seq });
    }
  );
  assert.equal(verifier.isWriteLocked(posA), false);
  assert.equal(resB.effects, FX.UNKNOWN);
  assert.equal(verifier.isWriteLocked(posB), true);
  assert.equal(verifier.uncertainCells.has('2,64,2'), true);

  // Second -1 slot 36 debit releases B's late fence.
  ledger.apply(botReg, { windowId: 0, slot: 36, item: { present: true, itemId: 4, itemCount: 3 } }, false);
  body.emit('serverInventory', { epoch: 1, dimension: 'overworld', seq: ledger.seq });
  assert.equal(verifier.isWriteLocked(posB), false);
});

test('ActionTxnManager resolves server rollback packets immediately without 1500ms stall', async () => {
  const { body, ledger } = createTestBody();
  const verifier = new PlacementVerifier(body, { timeoutMs: 1500 });
  const txn = new ActionTxnManager({ body, placementVerifier: verifier, ledger, defaultTimeoutMs: 1500, settleMs: 280 });
  const cellTarget = { x: 2, y: 64, z: 3 };
  const watchCell = { x: 2, y: 63, z: 3 };
  body._blocks.set('2,64,3', { name: 'air', stateId: 0, properties: {} });
  body._blocks.set('2,63,3', { name: 'stone', stateId: 1, properties: {} });

  // 1. Async post-dispatch server rollback (air -> air) resolves immediately as rejected_by_server & frees fence.
  const started = performance.now();
  const p = txn.run(
    {
      writeCells: [cellTarget],
      watchCells: [watchCell],
      targetCells: [{ pos: cellTarget, expectedStates: ['cobblestone'] }],
      timeoutMs: 1500,
      match: (obs) => obs.changedBlocks.some((b) => b.pos.x === 2 && b.afterState === 'cobblestone'),
    },
    () => {
      // Passive no-op echo on unrelated watchCell must NOT falsely reject.
      setTimeout(() => {
        body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: watchCell, state: 'stone', stateId: 1, properties: {} });
      }, 5);
      setTimeout(() => {
        body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: cellTarget, state: 'air', stateId: 0, properties: {} });
      }, 15);
    }
  );
  const res = await p;
  const elapsedMs = performance.now() - started;
  assert.ok(elapsedMs < 300, `Expected immediate rollback resolution, took ${elapsedMs.toFixed(1)}ms`);
  assert.equal(res.status, 'blocked');
  assert.equal(res.dispatch, 'sent');
  assert.equal(res.effects, FX.CONFIRMED);
  assert.equal(res.goalMet, false);
  assert.equal(res.confirmed, false);
  assert.equal(res.reason, 'rejected_by_server');
  assert.deepEqual(res.fencedCells, []);
  assert.equal(verifier.isWriteLocked(cellTarget), false);

  // 2. Synchronous rollback inside send() also resolves immediately as rejected_by_server.
  const syncCell = { x: 4, y: 64, z: 3 };
  body._blocks.set('4,64,3', { name: 'air', stateId: 0, properties: {} });
  const syncRes = await txn.run(
    {
      writeCells: [syncCell],
      expectedAfter: { block: 'cobblestone' },
      timeoutMs: 1500,
      match: (obs) => obs.changedBlocks.some((b) => b.pos.x === 4 && b.afterState === 'cobblestone'),
    },
    () => {
      body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: syncCell, state: 'air', stateId: 0, properties: {} });
    }
  );
  assert.equal(syncRes.status, 'blocked');
  assert.equal(syncRes.dispatch, 'sent');
  assert.equal(syncRes.effects, FX.CONFIRMED);
  assert.equal(syncRes.reason, 'rejected_by_server');
  assert.equal(verifier.isWriteLocked(syncCell), false);
});

test('PlacementVerifier expires held uncertain fences after TTL while never expiring active in-flight writes', async () => {
  let now = 10_000;
  const { body } = createTestBody();
  const verifier = new PlacementVerifier(body, {
    timeoutMs: 400,
    uncertainTtlMs: 2500,
    clock: () => now,
  });
  const txn = new ActionTxnManager({ body, placementVerifier: verifier, defaultTimeoutMs: 40, settleMs: 30 });
  const cellA = { x: 10, y: 64, z: 10 };
  body._blocks.set('10,64,10', { name: 'air', stateId: 0, properties: {} });

  // Timeout creates a held uncertain fence at now = 10_000.
  const timedOut = await txn.run(
    {
      writeCells: [cellA],
      timeoutMs: 30,
      match: (obs) => obs.changedBlocks.some((b) => b.afterState === 'cobblestone'),
    },
    () => {}
  );
  assert.equal(timedOut.effects, FX.UNKNOWN);
  assert.equal(verifier.isWriteLocked(cellA), true);
  assert.equal(verifier.uncertainCells.size, 1);

  // Within TTL (<2500ms): remains fenced and blocks new writes.
  now = 12_000;
  assert.equal(verifier.uncertainCells.has('10,64,10'), true);
  assert.equal(verifier.isWriteLocked(cellA), true);
  await assert.rejects(
    txn.run({ writeCells: [cellA], match: () => true }, () => {}),
    (err) => err?.details?.reason === 'write_fence'
  );

  // Past TTL (>=2500ms): self-heals dynamically on fence/set read and unblocks future writes.
  now = 12_500;
  assert.equal(verifier.uncertainCells.size, 0);
  assert.equal(verifier.uncertainCells.has('10,64,10'), false);
  assert.equal(verifier.isWriteLocked(cellA), false);

  // Active in-flight write must NEVER be expired even if clock advances past uncertainTtlMs.
  const cellActive = { x: 11, y: 64, z: 10 };
  const activePromise = verifier.place(
    { epoch: 1, pos: cellActive, expectedState: 'stone' },
    () => {
      now += 5000;
      assert.equal(verifier.pruneExpired(), 0);
      assert.equal(verifier.isWriteLocked(cellActive), true);
      body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: cellActive, state: 'stone', stateId: 1, properties: {} });
    }
  );
  const activeRes = await activePromise;
  assert.equal(activeRes.confirmed, true);
  assert.equal(verifier.isWriteLocked(cellActive), false);
});

test('PlacementVerifier preserves -1 placement debit evidence during simultaneous same-item pickup', async () => {
  const { body, ledger } = createTestBody();
  const verifier = new PlacementVerifier(body, { timeoutMs: 250 });
  const txn = new ActionTxnManager({ body, placementVerifier: verifier, ledger, defaultTimeoutMs: 250, settleMs: 40 });
  const botReg = { registry: { items: { 4: { name: 'cobblestone' } } } };

  // Case 1: ActionTxn sees -1 debit, then +1 pickup on same slot 36 BEFORE block_change arrives.
  const pos1 = { x: 15, y: 64, z: 15 };
  body._blocks.set('15,64,15', { name: 'air', stateId: 0, properties: {} });
  ledger.apply(botReg, { windowId: 0, slot: 36, item: { present: true, itemId: 4, itemCount: 10 } }, false);

  const res1 = await txn.run(
    {
      writeCells: [pos1],
      watchSlots: [36],
      timeoutMs: 250,
      match: (obs) =>
        obs.changedBlocks.some((b) => b.pos.x === 15 && b.afterState === 'cobblestone') &&
        obs.changedSlots.some((s) => s.slot === 36 && s.before?.name === 'cobblestone' && s.countDelta === -1),
    },
    () => {
      setTimeout(() => {
        ledger.apply(botReg, { windowId: 0, slot: 36, item: { present: true, itemId: 4, itemCount: 9 } }, false);
        body.emit('serverInventory', { epoch: 1, dimension: 'overworld', seq: ledger.seq });
      }, 5);
      setTimeout(() => {
        ledger.apply(botReg, { windowId: 0, slot: 36, item: { present: true, itemId: 4, itemCount: 10 } }, false);
        body.emit('serverInventory', { epoch: 1, dimension: 'overworld', seq: ledger.seq });
      }, 10);
      setTimeout(() => {
        body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: pos1, state: 'cobblestone', stateId: 4, properties: {} });
      }, 20);
    }
  );
  assert.equal(res1.effects, FX.CONFIRMED);
  assert.equal(res1.goalMet, true);
  assert.equal(verifier.isWriteLocked(pos1), false);

  // Case 2: PlacementVerifier.place() sees +1 pickup then -1 debit (or -1 then +1) and confirms cleanly.
  const pos2 = { x: 16, y: 64, z: 15 };
  const placePromise = verifier.place(
    {
      epoch: 1,
      pos: pos2,
      expectedState: 'cobblestone',
      before: 10,
      startSeq: ledger.seq,
      receiptScope: () => true,
    },
    () => {
      setTimeout(() => {
        ledger.apply(botReg, { windowId: 0, slot: 36, item: { present: true, itemId: 4, itemCount: 9 } }, false);
        body.emit('serverInventory', { epoch: 1, dimension: 'overworld', seq: ledger.seq });
      }, 5);
      setTimeout(() => {
        ledger.apply(botReg, { windowId: 0, slot: 36, item: { present: true, itemId: 4, itemCount: 10 } }, false);
        body.emit('serverInventory', { epoch: 1, dimension: 'overworld', seq: ledger.seq });
      }, 10);
      setTimeout(() => {
        body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: pos2, state: 'cobblestone', stateId: 4, properties: {} });
      }, 20);
    }
  );
  const placeRes = await placePromise;
  assert.equal(placeRes.confirmed, true);
  assert.equal(verifier.isWriteLocked(pos2), false);
});

test('W2A-3: ActionTxn tightened defaults, per-entry fenceTtlMs, early rollback release, and defense/dimension helpers', async () => {
  const { body, bot } = createTestBody();
  let now = 1000;
  const verifier = new PlacementVerifier(body, { timeoutMs: 250, clock: () => now, uncertainTtlMs: 2500 });
  const txn = new ActionTxnManager({ body, placementVerifier: verifier, ledger: body._ledger });
  assert.equal(txn.settleMs, 150);
  assert.equal(txn.graceMs, 35);

  const cellShort = { x: 20, y: 64, z: 20 };
  body._blocks.set('20,64,20', { name: 'oak_door', stateId: 11, properties: { open: false } });
  let rolledBack = 0;
  const resShort = await txn.run(
    {
      writeCells: [cellShort],
      timeoutMs: 40,
      fenceTtlMs: 600,
      onLateRollback: (pkt) => {
        if (pkt.stateId === 11) { rolledBack++; return true; }
        return false;
      },
      match: () => false,
    },
    () => {}
  );
  assert.equal(resShort.effects, FX.UNKNOWN);
  assert.equal(verifier.isWriteLocked(cellShort), true);
  now += 650;
  assert.equal(verifier.pruneExpired(), 1);
  assert.equal(verifier.isWriteLocked(cellShort), false);

  // Early rollback release via onLateRollback before TTL expires
  const cellRollback = { x: 21, y: 64, z: 20 };
  body._blocks.set('21,64,20', { name: 'lever', stateId: 5, properties: {} });
  await txn.run(
    {
      writeCells: [cellRollback],
      timeoutMs: 40,
      fenceTtlMs: 600,
      onLateRollback: (pkt) => pkt.stateId === 5,
      match: () => false,
    },
    () => {}
  );
  assert.equal(verifier.isWriteLocked(cellRollback), true);
  body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: cellRollback, state: 'lever', stateId: 5, properties: {} });
  assert.equal(verifier.isWriteLocked(cellRollback), false);

  // sendArmSwing
  const packets = [];
  bot._client.write = (name, data) => packets.push({ name, data });
  sendArmSwing(bot, 0);
  assert.deepEqual(packets, [{ name: 'arm_animation', data: { hand: 0 } }]);

  // targeting DPS shield discipline & creeperEarlyRange
  const creeper = { id: 1, name: 'creeper', position: { x: 0, y: 64, z: 3 }, velocity: { x: 0, y: 0, z: 0 } };
  const unraised = estimateConservativeDpsUpperBound([creeper], { position: { x: 0, y: 64, z: 0 }, shieldEquipped: true, shieldRaised: false });
  const bare = estimateConservativeDpsUpperBound([creeper], { position: { x: 0, y: 64, z: 0 }, shieldEquipped: false, shieldRaised: false });
  const raised = estimateConservativeDpsUpperBound([creeper], { position: { x: 0, y: 64, z: 0 }, shieldEquipped: true, shieldRaised: true });
  assert.equal(unraised, bare);
  assert.ok(Math.abs(raised - bare * 0.25) < 1e-3);
  assert.equal(isCreeperImminent(creeper, { position: { x: 0, y: 64, z: 0 } }, { creeperEarlyRange: 2.5 }), false);

  // defense-planner
  const eq = { head: { name: 'elytra', armorPoints: 0 }, chest: { name: 'iron_chestplate', durabilityUsed: 10 }, offhand: { name: 'totem_of_undying' } };
  const upgrade = chooseBetterArmor([{ slot: 9, name: 'diamond_helmet', count: 1 }, { slot: 10, name: 'diamond_chestplate', count: 1 }], eq);
  assert.equal(upgrade?.name, 'diamond_chestplate');
  const tactical = planTacticalDefense({
    threats: [{ id: 1, name: 'skeleton', dist: 8, isRanged: true }],
    health: 20,
    shieldEquipped: true,
    shieldRaised: false,
    hasShieldInBag: true,
  });
  assert.equal(tactical.action, 'engage');
  const tacticalProj = planTacticalDefense({
    pos: { x: 0, y: 64, z: 0 },
    threats: [{ id: 1, name: 'skeleton', dist: 8, isRanged: true }],
    projectiles: [{ id: 9, name: 'arrow', pos: { x: 2, y: 64.9, z: 0 },
      velocity: { x: -1, y: 0, z: 0 }, blockable: true, shooterId: 1 }],
    health: 4,
    shieldEquipped: true,
    shieldRaised: false,
    hasShieldInBag: true,
  });
  assert.equal(tacticalProj.action, 'shield_block');
  assert.equal(tacticalProj.decision.emergency.kind, 'projectile');

  // readDimensionTypes & MineflayerFallWater preempt
  const req = createRequire(import.meta.url);
  const mcData = req('minecraft-data')('1.20.1');
  const dimMap = readDimensionTypes(mcData.loginPacket.dimensionCodec);
  assert.deepEqual(dimMap.get('overworld'), { ultrawarm: false, bedWorks: true, respawnAnchorWorks: false });
  assert.deepEqual(dimMap.get('the_nether'), { ultrawarm: true, bedWorks: false, respawnAnchorWorks: true });
  assert.deepEqual(dimMap.get('the_end'), { ultrawarm: false, bedWorks: false, respawnAnchorWorks: false });

  const preempts = [];
  const fallDriver = {
    halted: false,
    session: {
      bot: {
        quickBarSlot: 0,
        heldItem: { name: 'water_bucket', count: 1 },
        inventory: { slots: Object.assign(new Array(46).fill(null), { 36: { name: 'water_bucket', count: 1 } }) },
        entity: { position: { x: 0, y: 80, z: 0 }, velocity: { x: 0, y: -0.1, z: 0 }, isInWater: false, isInLava: false },
        look: async () => {},
        activateItem: () => {},
        deactivateItem: () => {},
      },
    },
    snapshot: () => ({ ultrawarm: false, position: { x: 0, y: 80, z: 0 }, inventorySlots: [] }),
    navigationPort: { requestFallWaterPreempt: (info) => preempts.push(info) },
  };
  const fw = new MineflayerFallWater(fallDriver);
  fw.tick(100);
  fallDriver.session.bot.entity.position.y = 75;
  fallDriver.session.bot.entity.velocity.y = -0.6;
  fw.tick(200);
  fw.tick(250);
  assert.equal(preempts.length, 1);
});

test('W2-X RED/GREEN: input-763 per-connection monotonic sequence counter interleaves across dig/place/use and ignores epoch', async () => {
  const input763 = await import('../../dist/body/protocol/input-763.js');
  assert.equal(typeof input763.createSequenceCounter, 'function');
  assert.equal(typeof input763.nextSequenceId, 'function');
  assert.equal(typeof input763.resetSequenceCounter, 'function');

  const writes = [];
  const botA = {
    entity: { position: { x: 0.5, y: 64, z: 0.5 }, yaw: 0, pitch: 0, onGround: true, eyeHeight: 1.62 },
    _client: { write: (type, data) => writes.push({ bot: 'A', type, data }) },
    activateItem(offHand) {
      this.usingHeldItem = true;
      this._client.write('use_item', { hand: offHand ? 1 : 0, sequence: 0 });
    },
  };
  const botB = {
    entity: { position: { x: 0.5, y: 64, z: 0.5 }, yaw: 0, pitch: 0, onGround: true, eyeHeight: 1.62 },
    _client: { write: (type, data) => writes.push({ bot: 'B', type, data }) },
  };

  sendUseItem(botA, { hand: 0, instant: true });
  sendBlockPlace(botA, { pos: { x: 1, y: 64, z: 0 }, normal: { x: 0, y: 1, z: 0 } });
  const seq3 = input763.nextSequenceId(botA);
  sendUseItem(botA, { hand: 1, instant: true });
  // Business epoch change does not reset connection sequence; botB has independent counter.
  const seqB1 = input763.nextSequenceId(botB);
  assert.deepEqual(
    writes.filter((w) => w.bot === 'A').map((w) => [w.type, w.data.sequence]),
    [
      ['use_item', 1],
      ['block_place', 2],
      ['use_item', 4],
    ]
  );
  assert.equal(seq3, 3);
  assert.equal(seqB1, 1);

  // Explicit sequence does not advance connection counter; resetSequenceCounter resets connection counter.
  sendBlockPlace(botA, { pos: { x: 2, y: 64, z: 0 }, normal: { x: 0, y: 1, z: 0 }, sequence: 99 });
  assert.equal(writes.at(-1).data.sequence, 99);
  assert.equal(input763.nextSequenceId(botA), 5);

  input763.resetSequenceCounter(botA);
  sendUseItem(botA, { hand: 0, instant: true });
  assert.equal(writes.at(-1).data.sequence, 1);
});

test('W2-X RED/GREEN: dig-763 state machine, ack watermark, no fake local air, mid-dig vs post-finish tool break, and Unbreaking', async (t) => {
  const { DIG_STATES, createDig763Controller, createDig763Plugin } = await import('../../dist/body/protocol/dig-763.js');
  const { resetSequenceCounter } = await import('../../dist/body/protocol/input-763.js');

  const createDigBot = () => {
    const writes = [];
    let fakeAirUpdates = 0;
    const ledger = new PlayerSlots();
    const bot = Object.assign(new EventEmitter(), {
      _client: new EventEmitter(),
      registry: {
        items: { 10: { name: 'iron_pickaxe' }, 11: { name: 'stick' } },
        blocksByStateId: { 0: { id: 0, name: 'air' }, 1: { id: 1, name: 'stone' } },
      },
      game: { dimension: 'overworld', gameMode: 'survival' },
      entity: { position: { x: 0.5, y: 64, z: 0.5 }, eyeHeight: 1.62, onGround: true, effects: {} },
      quickBarSlot: 0,
      heldItem: { type: 10, name: 'iron_pickaxe', slot: 36, count: 1, enchants: [] },
      inventory: { slots: Array(46).fill(null) },
      swingArm: () => {},
      lookAt: async () => {},
      _updateBlockState: () => { fakeAirUpdates++; },
      getEquipmentDestSlot: () => 5,
    });
    bot.inventory.slots[36] = bot.heldItem;
    bot._client.write = (type, data) => {
      writes.push({ type, data });
      return true;
    };
    ledger.apply(bot, { windowId: 0, slot: 36, item: { present: true, itemId: 10, itemCount: 1, nbtData: { Damage: 249 } } }, false);
    return { bot, ledger, writes, getFakeAirUpdates: () => fakeAirUpdates };
  };

  // 1. Finished dig never writes fake local air, tracks ack watermark without treating ack as break proof, and ignores post-finish tool break.
  {
    const { bot, ledger, writes, getFakeAirUpdates } = createDigBot();
    resetSequenceCounter(bot);
    let epoch = 1;
    let dim = 'overworld';
    const ctrl = createDig763Controller(bot, {
      ledger,
      getEpoch: () => epoch,
      getDimension: () => dim,
      confirmTimeoutMs: 120,
    });
    const block = { name: 'stone', stateId: 1, diggable: true, position: { x: 1, y: 64, z: 0 }, digTime: () => 15 };
    const transitions = [];
    const session = ctrl.startDig(block, 'ignore', { x: -1, y: 0, z: 0 }, { onTransition: (s) => transitions.push(s) });
    assert.equal(session.state, DIG_STATES.STARTED);
    assert.equal(bot.targetDigBlock, block);
    assert.deepEqual(
      { ...writes[0].data, location: { x: writes[0].data.location.x, y: writes[0].data.location.y, z: writes[0].data.location.z } },
      { status: 0, location: block.position, face: 4, sequence: 1 }
    );

    // Ack watermark advances on 0x06 but does NOT confirm break.
    bot._client.emit('acknowledge_player_digging', { sequenceId: 1 });
    assert.equal(ctrl.ackWatermark, 1);

    await delay(25);
    assert.equal(session.state, DIG_STATES.FINISHED);
    assert.equal(bot.targetDigBlock, null);
    assert.equal(getFakeAirUpdates(), 0, 'dig-763 must never fake local air via _updateBlockState');
    assert.deepEqual(
      { ...writes[1].data, location: { x: writes[1].data.location.x, y: writes[1].data.location.y, z: writes[1].data.location.z } },
      { status: 2, location: block.position, face: 4, sequence: 2 }
    );

    // Tool breaks via set_slot + heldItemChanged(null) AFTER status: 2 -> must NOT send spurious status: 1 cancel!
    ledger.apply(bot, { windowId: 0, slot: 36, item: { present: false } }, false);
    bot.heldItem = null;
    bot.inventory.slots[36] = null;
    bot.emit('heldItemChanged', null);
    ctrl.stopDigging();
    assert.equal(writes.filter((w) => w.data.status === 1).length, 0);

    // Wrong-epoch / wrong-dimension block_change ignored; ack alone does not resolve.
    bot._client.emit('acknowledge_player_digging', { sequenceId: 2 });
    assert.equal(ctrl.ackWatermark, 2);
    bot._client.emit('block_change', { location: { x: 1, y: 64, z: 0 }, type: 0, epoch: 99 });
    bot._client.emit('block_change', { location: { x: 1, y: 64, z: 0 }, type: 0, dimension: 'the_nether' });
    assert.equal(session.state, DIG_STATES.FINISHED);

    // Same-epoch multi_block_change confirms break.
    const cx = 0, cy = 4, cz = 0; // (1,64,0) -> lx=1, ly=0, lz=0
    const rec = (0n << 12n) | (1n << 8n) | (0n << 4n) | 0n;
    bot._client.emit('multi_block_change', { chunkCoordinates: { x: cx, y: cy, z: cz }, records: [rec] });
    const receipt = await session.promise;
    assert.equal(receipt.state, DIG_STATES.MATCHED);
    assert.deepEqual(transitions, ['prepared', 'started', 'finished', 'matched']);

    // Consecutive dig after 1-durability pickaxe break sees empty hand from ledger even if bot.heldItem had stale metadata.
    bot.heldItem = { type: 10, name: 'iron_pickaxe', slot: 36, count: 1 };
    const staleSeen = [];
    const block2 = {
      name: 'stone',
      stateId: 1,
      diggable: true,
      position: { x: 2, y: 64, z: 0 },
      digTime: (toolType) => {
        staleSeen.push(toolType);
        return 10;
      },
    };
    const s2 = ctrl.startDig(block2, 'ignore', { x: -1, y: 0, z: 0 });
    assert.deepEqual(staleSeen, [null], 'consecutive dig after 1-durability break must not use stale pre-break tool metadata');
    bot._client.emit('block_change', { location: block2.position, type: 0 });
    await s2.promise;
  }

  // 2. Mid-dig (started) tool break or swap cancels cleanly with status: 1 -> cancelled.
  {
    const { bot, ledger, writes } = createDigBot();
    const ctrl = createDig763Controller(bot, { ledger, confirmTimeoutMs: 120 });
    const block = { name: 'stone', stateId: 1, diggable: true, position: { x: 1, y: 64, z: 0 }, digTime: () => 500 };
    const session = ctrl.startDig(block, 'ignore', { x: -1, y: 0, z: 0 });
    assert.equal(session.state, DIG_STATES.STARTED);
    ledger.apply(bot, { windowId: 0, slot: 36, item: { present: true, itemId: 11, itemCount: 1 } }, false);
    bot.heldItem = { type: 11, name: 'stick', slot: 36, count: 1 };
    bot.emit('heldItemChanged', bot.heldItem);
    const res = await session.promise;
    assert.equal(res.state, DIG_STATES.CANCELLED);
    assert.deepEqual(writes.map((w) => [w.data.status, w.data.face]), [[0, 4], [1, 4]]);
  }

  // 3. Unbreaking preserves durability (no set_slot) -> does not hang; rejected & unknown terminal states work.
  {
    const { bot, ledger } = createDigBot();
    const ctrl = createDig763Controller(bot, { ledger, confirmTimeoutMs: 50 });
    const block = { name: 'stone', stateId: 1, diggable: true, position: { x: 1, y: 64, z: 0 }, digTime: () => 5 };
    const sUnbreaking = ctrl.startDig(block, 'ignore', { x: -1, y: 0, z: 0 });
    await delay(15);
    bot._client.emit('block_change', { location: block.position, type: 0 });
    assert.equal((await sUnbreaking.promise).state, DIG_STATES.MATCHED);

    const sRejected = ctrl.startDig(block, 'ignore', { x: -1, y: 0, z: 0 });
    await delay(15);
    bot._client.emit('block_change', { location: block.position, type: 1 });
    assert.equal((await sRejected.promise).state, DIG_STATES.REJECTED);

    const sUnknown = ctrl.startDig(block, 'ignore', { x: -1, y: 0, z: 0 });
    assert.equal((await sUnknown.promise).state, DIG_STATES.UNKNOWN);
  }

  // 4. createDig763Plugin no longer regex-patches mineflayer's digging.js source, and cancelled is unreachable from prepared/finished.
  {
    const { bot, ledger, writes } = createDigBot();
    createDig763Plugin({ ledger, confirmTimeoutMs: 50 })(bot);
    assert.equal(typeof bot.dig, 'function');
    assert.equal(bot.dig.toString().includes('_updateBlockState'), false);

    // Pre-send abort while in prepared (during lookAt) never enters started and never sends status: 1.
    const lookGate = Promise.withResolvers();
    bot.lookAt = () => lookGate.promise;
    const preCtrl = new AbortController();
    const block = { name: 'stone', stateId: 1, diggable: true, position: { x: 1, y: 64, z: 0 }, digTime: () => 50 };
    const preSession = bot.dig763.startDig(block, false, 'auto', { signal: preCtrl.signal });
    assert.equal(preSession.state, DIG_STATES.PREPARED);
    assert.equal(preSession.cancel(), false);
    bot.stopDigging();
    preCtrl.abort();
    lookGate.resolve();
    const preRes = await preSession.promise;
    assert.notEqual(preRes.state, DIG_STATES.CANCELLED);
    assert.equal(writes.length, 0);
  }
});

test('W2-X RED/GREEN: PlacementVerifier splits isGeometryUncertain vs isWriteLocked and cleans up deterministically on chunkUnload/death/dimension', async () => {
  let now = 5000;
  const { body, bot, ledger } = createTestBody();
  const verifier = new PlacementVerifier(body, { timeoutMs: 200, digConfirmTimeoutMs: 120, uncertainTtlMs: 500, clock: () => now });
  const txn = new ActionTxnManager({ body, placementVerifier: verifier, ledger, defaultTimeoutMs: 80, settleMs: 30 });
  const digPos = { x: 1, y: 64, z: 0 };
  const digKey = '1,64,0';

  // 1. verifyDig with afterBreak (mc.dig collect:true pattern): block_change immediately clears isGeometryUncertain while keeping isWriteLocked!
  let geoDuringPickup = null;
  let lockDuringPickup = null;
  await verifier.verifyDig(
    { epoch: 1, pos: digPos, prevStateId: 1 },
    () => {
      assert.equal(verifier.isWriteLocked(digKey), true);
      assert.equal(verifier.isGeometryUncertain(digKey), true);
      body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: digPos, state: 'air', stateId: 0, properties: {} });
    },
    async () => {
      geoDuringPickup = verifier.isGeometryUncertain(digKey);
      lockDuringPickup = verifier.isWriteLocked(digKey);
      // Overlapping write must STILL be blocked by isWriteLocked while pickup runs.
      await assert.rejects(
        verifier.place({ epoch: 1, pos: digPos, expectedState: 'stone' }, () => {}),
        (err) => err?.details?.reason === 'write_fence'
      );
    }
  );
  assert.equal(geoDuringPickup, false, 'matching block_change must clear isGeometryUncertain immediately for navigation');
  assert.equal(lockDuringPickup, true, 'isWriteLocked must stay held across pickup/afterBreak window');
  assert.equal(verifier.isWriteLocked(digKey), false);
  assert.equal(verifier.isGeometryUncertain(digKey), false);

  // 2. Rollback during afterBreak re-locks both isGeometryUncertain and isWriteLocked, then TTL expires cleanly.
  await assert.rejects(
    verifier.verifyDig(
      { epoch: 1, pos: digPos, prevStateId: 1 },
      () => {
        body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: digPos, state: 'air', stateId: 0, properties: {} });
        assert.equal(verifier.isGeometryUncertain(digKey), false);
      },
      async () => {
        body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: digPos, state: 'stone', stateId: 1, properties: {} });
        assert.equal(verifier.isGeometryUncertain(digKey), true, 'rollback during afterBreak must re-lock geometry uncertainty');
      }
    ),
    { code: E.UNCONFIRMED_EFFECT }
  );
  assert.equal(verifier.isWriteLocked(digKey), true);
  assert.equal(verifier.isGeometryUncertain(digKey), true);
  now += 600;
  assert.equal(verifier.isGeometryUncertain(digKey), false);
  assert.equal(verifier.isWriteLocked(digKey), false);

  // 3. Late packets after timeout / dimension change / epoch change cannot misconfirm an old txn or double-claim tokens.
  const botReg = { registry: { items: { 4: { name: 'cobblestone' } } } };
  ledger.apply(botReg, { windowId: 0, slot: 36, item: { present: true, itemId: 4, itemCount: 5 } }, false);
  const latePos = { x: 18, y: 64, z: 18 };
  const lateTxn = await txn.run(
    {
      writeCells: [latePos],
      watchSlots: [36],
      timeoutMs: 30,
      match: (obs) => obs.changedBlocks.some((b) => b.pos.x === 18 && b.afterState === 'cobblestone'),
    },
    () => {}
  );
  assert.equal(lateTxn.effects, FX.UNKNOWN);
  assert.equal(verifier.isWriteLocked('18,64,18'), true);

  // Confirming block geometry clears isGeometryUncertain while isWriteLocked stays true waiting on inventory.
  const splitPos = { x: 19, y: 64, z: 18 };
  const splitTxn = await txn.run(
    {
      writeCells: [splitPos],
      watchSlots: [36],
      timeoutMs: 30,
      match: (obs) =>
        obs.changedBlocks.some((b) => b.pos.x === 19 && b.afterState === 'cobblestone') &&
        obs.changedSlots.some((s) => s.slot === 36 && s.countDelta === -1),
    },
    () => {
      body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: splitPos, state: 'cobblestone', stateId: 4, properties: {} });
    }
  );
  assert.equal(splitTxn.effects, FX.UNKNOWN);
  assert.equal(verifier.isGeometryUncertain(splitPos), false);
  assert.equal(verifier.isWriteLocked(splitPos), true);

  // Chunk unload (chunkX=1, chunkZ=1) deterministically cleans up held fences & geometry uncertainty in that chunk.
  body.emit('chunkUnload', { chunkX: 1, chunkZ: 1 });
  assert.equal(verifier.isWriteLocked('18,64,18'), false);
  assert.equal(verifier.isGeometryUncertain('18,64,18'), false);
  assert.equal(verifier.isWriteLocked(splitPos), false);

  // Epoch change cleans up and prevents late packets from old epoch misconfirming or claiming tokens in new epoch.
  const epochPos = { x: 3, y: 64, z: 4 };
  const oldEpochTxn = await txn.run(
    {
      writeCells: [epochPos],
      watchSlots: [36],
      timeoutMs: 25,
      match: (obs) =>
        obs.changedBlocks.some((b) => b.pos.x === 3 && b.afterState === 'cobblestone') &&
        obs.changedSlots.some((s) => s.slot === 36 && s.countDelta === -1),
    },
    () => {}
  );
  assert.equal(oldEpochTxn.effects, FX.UNKNOWN);
  assert.equal(verifier.isWriteLocked(epochPos), true);
  body.setEpoch(2);
  assert.equal(verifier.isWriteLocked(epochPos), false);
  body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: epochPos, state: 'cobblestone', stateId: 4, properties: {} });
  ledger.apply(botReg, { windowId: 0, slot: 36, item: { present: true, itemId: 4, itemCount: 4 } }, false);
  body.emit('serverInventory', { epoch: 1, dimension: 'overworld', seq: ledger.seq });
  assert.equal(oldEpochTxn.effects, FX.UNKNOWN);

  // Death & dimension change clean up deterministically, and stale packets after dimension change cannot confirm.
  const deathPos = { x: 4, y: 64, z: 4 };
  await txn.run({ writeCells: [deathPos], timeoutMs: 25, match: () => false }, () => {});
  assert.equal(verifier.isWriteLocked(deathPos), true);
  body.emit('lifecycle', { epoch: 2, type: 'death' });
  assert.equal(verifier.isWriteLocked(deathPos), false);
  assert.equal(verifier.isGeometryUncertain(deathPos), false);

  const dimPos = { x: 5, y: 64, z: 5 };
  const activeInNether = txn.run(
    {
      writeCells: [dimPos],
      timeoutMs: 200,
      match: (obs) => obs.changedBlocks.some((b) => b.pos.x === 5 && b.afterState === 'stone'),
    },
    () => {
      body._dim = 'the_nether';
      bot.game.dimension = 'the_nether';
      body.emit('lifecycle', { epoch: 2, type: 'dimension', dimension: 'the_nether' });
      body.emit('serverBlock', { epoch: 2, dimension: 'overworld', pos: dimPos, state: 'stone', stateId: 1, properties: {} });
    }
  );
  const dimRes = await activeInNether;
  assert.equal(dimRes.effects, FX.UNKNOWN);
  assert.equal(verifier.isWriteLocked(dimPos), false);
});

test('Batch1 RED/GREEN: ActionTxn and dig-763 ignore softYieldSignal once sending/STARTED while aborting cleanly pre-send', async () => {
  const { body, bot, ledger } = createTestBody();
  const verifier = new PlacementVerifier(body, { timeoutMs: 200, digConfirmTimeoutMs: 120, uncertainTtlMs: 500 });
  const txn = new ActionTxnManager({ body, placementVerifier: verifier, ledger, defaultTimeoutMs: 120, settleMs: 30 });

  // 1. ActionTxn aborts cleanly as notSent when softYieldSignal aborts before sending.
  const preYield = new AbortController();
  const p1 = { x: 6, y: 64, z: 0 };
  let preSendCalls = 0;
  await assert.rejects(
    txn.run(
      {
        writeCells: [p1],
        softYieldSignal: preYield.signal,
        beforeSend: () => { preYield.abort('owner_query'); },
        match: (obs) => obs.changedBlocks.some((b) => b.pos.x === 6 && b.afterState === 'stone'),
      },
      () => { preSendCalls++; }
    ),
    (err) => err?.details?.dispatch === 'notSent' && err?.details?.reason === 'yielded_to_owner'
  );
  assert.equal(preSendCalls, 0);
  assert.equal(verifier.isWriteLocked(p1), false);

  // 2. ActionTxn keeps waiting and confirms once send() has begun even if softYieldSignal aborts mid-send.
  const inFlightYield = new AbortController();
  const p2 = { x: 7, y: 64, z: 0 };
  const txnPromise = txn.run(
    {
      writeCells: [p2],
      softYieldSignal: inFlightYield.signal,
      timeoutMs: 120,
      match: (obs) => obs.changedBlocks.some((b) => b.pos.x === 7 && b.afterState === 'stone'),
    },
    () => {
      inFlightYield.abort('owner_query');
      setImmediate(() => {
        body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: p2, state: 'stone', stateId: 1, properties: {} });
      });
    }
  );
  const inFlightRes = await txnPromise;
  assert.equal(inFlightRes.dispatch, 'sent');
  assert.equal(inFlightRes.effects, FX.CONFIRMED);
  assert.equal(inFlightRes.goalMet, true);

  // 3. dig-763 aborts without packet in PREPARED on softYieldSignal, but completes single block when STARTED/FINISHED.
  const { DIG_STATES, createDig763Controller } = await import('../../dist/body/protocol/dig-763.js');
  const { resetSequenceCounter } = await import('../../dist/body/protocol/input-763.js');
  const writes = [];
  const digBot = Object.assign(new EventEmitter(), {
    _client: new EventEmitter(),
    registry: {
      items: { 10: { name: 'iron_pickaxe' } },
      blocksByStateId: { 0: { id: 0, name: 'air' }, 1: { id: 1, name: 'stone' } },
    },
    game: { dimension: 'overworld', gameMode: 'survival' },
    entity: { position: { x: 0.5, y: 64, z: 0.5 }, eyeHeight: 1.62, onGround: true, effects: {} },
    quickBarSlot: 0,
    heldItem: { type: 10, name: 'iron_pickaxe', slot: 36, count: 1 },
    inventory: { slots: Array(46).fill(null) },
    swingArm: () => {},
    lookAt: async () => {},
    _updateBlockState: () => {},
    getEquipmentDestSlot: () => 5,
  });
  digBot.inventory.slots[36] = digBot.heldItem;
  digBot._client.write = (type, data) => { writes.push({ type, data }); return true; };
  resetSequenceCounter(digBot);
  const ctrl = createDig763Controller(digBot, { confirmTimeoutMs: 120 });

  const lookGate = Promise.withResolvers();
  digBot.lookAt = () => lookGate.promise;
  const prepYield = new AbortController();
  const block1 = { name: 'stone', stateId: 1, diggable: true, position: { x: 1, y: 64, z: 0 }, digTime: () => 15 };
  const s1 = ctrl.startDig(block1, true, { x: -1, y: 0, z: 0 }, { softYieldSignal: prepYield.signal });
  assert.equal(s1.state, DIG_STATES.PREPARED);
  prepYield.abort('owner_query');
  lookGate.resolve();
  const r1 = await s1.promise;
  assert.equal(r1.state, DIG_STATES.ABORTED);
  assert.equal(r1.reason, 'yielded_to_owner');
  assert.equal(writes.length, 0);

  digBot.lookAt = async () => {};
  const startedYield = new AbortController();
  const s2 = ctrl.startDig(block1, 'ignore', { x: -1, y: 0, z: 0 }, { softYieldSignal: startedYield.signal });
  assert.equal(s2.state, DIG_STATES.STARTED);
  startedYield.abort('owner_query');
  await delay(25);
  assert.equal(s2.state, DIG_STATES.FINISHED);
  digBot._client.emit('block_change', { location: block1.position, type: 0 });
  const r2 = await s2.promise;
  assert.equal(r2.state, DIG_STATES.MATCHED);
  assert.equal(writes.filter((w) => w.data.status === 1).length, 0);
});

