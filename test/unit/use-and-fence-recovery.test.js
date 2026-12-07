import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Vec3 } from 'vec3';
import minecraftData from 'minecraft-data';

import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../dist/contracts/index.js';
import { BlockWritePolicy } from '../../dist/policy/block-write-policy.js';
import { OwnerRegistry } from '../../dist/policy/index.js';
import { ActionTxnManager, createMutationRecord, deriveOperationContext } from '../../dist/body/action-txn.js';
import { PlacementVerifier } from '../../dist/body/placement-verifier.js';
import { PlayerSlots } from '../../dist/body/inventory/player-slots.js';
import { TerrainView, key } from '../../dist/body/navigation/terrain.js';
import { WorldGeometry } from '../../dist/body/navigation/work-geometry.js';
import { executeUse } from '../../dist/body/v5/use-executor.js';
import { ChildProcessEngine, ScriptRunner } from '../../dist/runner/index.js';
import { ActionArbiter, DaemonCore, MissionSupervisor, REVOKE_REASONS } from '../../dist/daemon/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

const mcData = minecraftData('1.20.1');
const pt = (x, y = 64, z = 0) => ({ x, y, z });
const v3 = (x, y, z) => new Vec3(x, y, z);

function createWorldBody(blocks = new Map(), { epoch = 1, dimension = 'overworld' } = {}) {
  const loadedCols = new Set(['0,0']);
  const ledger = new PlayerSlots();
  const bot = Object.assign(new EventEmitter(), {
    _client: new EventEmitter(),
    game: { dimension, minY: -64, height: 384 },
    registry: mcData,
    world: {
      getColumn: (cx, cz) => {
        if (!loadedCols.has(`${cx},${cz}`)) return null;
        return {
          minY: -64,
          worldHeight: 384,
          sections: Array.from({ length: 24 }, () => ({})),
          getBlockStateId: ({ x, y, z }) => {
            const wx = cx * 16 + x;
            const wz = cz * 16 + z;
            const b = blocks.get(`${wx},${y},${wz}`);
            return b?.stateId ?? 0;
          },
        };
      },
    },
    health: 20,
    food: 20,
    foodSaturation: 5,
    currentWindow: null,
    vehicle: null,
  });
  const body = Object.assign(new EventEmitter(), {
    epoch,
    _blocks: blocks,
    _loadedCols: loadedCols,
    _ledger: ledger,
    session: { bot },
    dimension: () => dimension,
    rawBlock: (pos) => blocks.get(key(pos)) ?? { name: 'air', stateId: 0, properties: {} },
    observedBlock: (pos) => blocks.get(key(pos)) ?? null,
    blockAt: (pos) => body.rawBlock(pos),
    authoritativeCount: (n) => ledger.count(n),
    authoritativeInventorySeq: () => ledger.seq,
    nearbyEntities: () => [],
    terrain: () => ({ describe: () => ({ shapes: [[0, 0, 0, 1, 1, 1]] }), data: mcData }),
  });
  return { body, bot, ledger };
}

test('Area 1: 600ms default TTL, fast live-chunk fence self-heal, coalesced inventory debit, and non-destructive ActionTxn', async (t) => {
  let now = 10_000;
  const blocks = new Map();
  const stoneId = mcData.blocksByName.stone.defaultState;
  const airId = mcData.blocksByName.air.defaultState;
  blocks.set('2,64,2', { name: 'stone', stateId: stoneId, properties: {} });
  const { body, ledger } = createWorldBody(blocks);
  const verifier = new PlacementVerifier(body, { timeoutMs: 25, digConfirmTimeoutMs: 25, clock: () => now });
  t.after(() => verifier.dispose());

  // 1a. Default uncertainTtlMs is reduced from 2500ms to 600ms.
  assert.equal(verifier.uncertainTtlMs, 600);

  // 1b. Fast live-chunk reconciliation self-heals held dig fence BEFORE TTL expires.
  const digPos = pt(2, 64, 2);
  const digMut = createMutationRecord();
  await assert.rejects(
    verifier.verifyDig({ epoch: 1, pos: digPos, prevStateId: stoneId, mutationRecord: digMut }, async () => true),
    { code: E.UNCONFIRMED_EFFECT },
  );
  assert.equal(verifier.isWriteLocked(digPos), true);
  assert.equal(verifier.isGeometryUncertain(digPos), true);

  // Live chunk now reflects air (e.g. map_chunk/multi_block_change) without a serverBlock packet and BEFORE TTL.
  blocks.set('2,64,2', { name: 'air', stateId: airId, properties: {} });
  assert.equal(verifier.isWriteLocked(digPos), false);
  assert.equal(verifier.isGeometryUncertain(digPos), false);
  assert.equal(digMut.hasConfirmedMutation(), true);
  assert.equal(digMut.hasPendingMutation(), false);

  // 1c. Fast live-chunk reconciliation in #reserve allows immediate re-write on healed cell.
  const extPos = pt(3, 64, 2);
  const txn = new ActionTxnManager({ body, placementVerifier: verifier, ledger, defaultTimeoutMs: 20, settleMs: 15 });
  const extMut = createMutationRecord();
  const rUnk = await txn.run(
    {
      writeCells: [extPos],
      mutationRecord: extMut,
      timeoutMs: 20,
      match: (obs) => obs.changedBlocks.some((b) => b.afterState === 'stone'),
    },
    () => { extMut.markInput(); },
  );
  assert.equal(rUnk.effects, FX.UNKNOWN);
  assert.equal(verifier.isWriteLocked(extPos), true);
  blocks.set('3,64,2', { name: 'stone', stateId: stoneId, properties: {} });
  // Reserving extPos again reconciles via live chunk instead of throwing write_fence!
  const handle = verifier.reserveExternalWrite({ epoch: 1, pos: extPos, keys: ['3,64,2'] });
  verifier.releaseExternalWrite(handle);
  assert.equal(extMut.hasConfirmedMutation(), true);

  // 1d. Coalesced inventory packet (-2 in one packet) confirms two placements cleanly while seq <= startSeq still rejects.
  const bareBody = Object.assign(new EventEmitter(), {
    epoch: 1,
    inv: { cobblestone: 5 },
    seq: 1,
    dimension: () => 'overworld',
    authoritativeCount: (n) => bareBody.inv[n] ?? 0,
    authoritativeInventorySeq: () => bareBody.seq,
  });
  const bareV = new PlacementVerifier(bareBody, { timeoutMs: 80 });
  t.after(() => bareV.dispose());
  const p1 = bareV.place({ epoch: 1, pos: pt(1, 64, 0), expectedState: 'cobblestone', before: 5, startSeq: 1 }, () => {});
  const p2 = bareV.place({ epoch: 1, pos: pt(2, 64, 0), expectedState: 'cobblestone', before: 4, startSeq: 1 }, () => {});
  // Single coalesced inventory packet drops count 5 -> 3 at seq 2.
  bareBody.inv.cobblestone = 3;
  bareBody.seq = 2;
  bareBody.emit('serverInventory', { epoch: 1, seq: 2 });
  bareBody.emit('serverBlock', { epoch: 1, pos: pt(1, 64, 0), state: 'cobblestone' });
  bareBody.emit('serverBlock', { epoch: 1, pos: pt(2, 64, 0), state: 'cobblestone' });
  const [res1, res2] = await Promise.all([p1, p2]);
  assert.deepEqual([res1.confirmed, res2.confirmed], [true, true]);

  // 1e. trackInventory:false skips beginExternalInventoryCapture & snapshotSlots; nonDestructive no-delta returns confirmed no_op without fence.
  let invCaptures = 0;
  let slotSnapshots = 0;
  const origBegin = verifier.beginExternalInventoryCapture.bind(verifier);
  verifier.beginExternalInventoryCapture = (...a) => { invCaptures++; return origBegin(...a); };
  const spyLedger = {
    seq: 1,
    windowGeneration: 0,
    snapshotSlots: () => { slotSnapshots++; return new Map(); },
  };
  const ndTxn = new ActionTxnManager({ body, placementVerifier: verifier, ledger: spyLedger, defaultTimeoutMs: 25, settleMs: 15 });
  const ndMut = createMutationRecord();
  const ndRes = await ndTxn.run(
    {
      writeCells: [pt(4, 64, 2)],
      trackInventory: false,
      nonDestructive: true,
      mutationRecord: ndMut,
      timeoutMs: 20,
      match: () => false,
    },
    () => { ndMut.markInput(); },
  );
  assert.deepEqual([invCaptures, slotSnapshots], [0, 0]);
  assert.deepEqual([ndRes.status, ndRes.effects, ndRes.goalMet, ndRes.reason, ndRes.fencedCells.length], ['blocked', FX.CONFIRMED, false, 'no_op', 0]);
  assert.equal(verifier.isWriteLocked(pt(4, 64, 2)), false);
  assert.equal(ndMut.hasPendingMutation(), false);

  // 1f. Reentrant body.blockAt calling isGeometryUncertain/isWriteLocked never overflows stack.
  const reentBody = Object.assign(new EventEmitter(), {
    epoch: 1,
    dimension: () => 'overworld',
    authoritativeCount: () => 0,
    authoritativeInventorySeq: () => 0,
    blockAt: (pos) => {
      reentV.isGeometryUncertain(pos);
      reentV.isWriteLocked(pos);
      return { name: 'stone', stateId: stoneId, properties: {} };
    },
  });
  const reentV = new PlacementVerifier(reentBody, { timeoutMs: 20, digConfirmTimeoutMs: 20, clock: () => now });
  t.after(() => reentV.dispose());
  await assert.rejects(
    reentV.verifyDig({ epoch: 1, pos: pt(9, 64, 9), prevStateId: stoneId }, async () => true),
    { code: E.UNCONFIRMED_EFFECT },
  );
  assert.equal(reentV.isWriteLocked(pt(9, 64, 9)), true);
  assert.equal(reentV.isGeometryUncertain(pt(9, 64, 9)), true);
  now += 650;
  assert.equal(reentV.pruneExpired(now), 1);
});

test('Area 2: Cell-scoped write fence, warm worker reuse on clean non-OK exits, and runtime vs param error distinction', async (t) => {
  // 2a. Single-cell block uncertainty fences same cell, allows unrelated cell, while cursorUnknown / ammo still globally fence.
  const runner = new ScriptRunner({ engine: new ChildProcessEngine({ prewarm: true }), wallMs: 4000, overrideDir: null });
  t.after(() => runner.close());

  const seenCells = [];
  const cellRes = await runner.run(
    `const r1 = await mc.dig({ pos: { x: 1, y: 64, z: 0 } });
     let sameErr = null;
     try { await mc.dig({ pos: { x: 1, y: 64, z: 0 } }); } catch (e) { sameErr = e.code; }
     const r2 = await mc.dig({ pos: { x: 2, y: 64, z: 0 } });
     return { r1, sameErr, r2 };`,
    (_id, { pos }, op) => {
      seenCells.push(pos.x);
      if (pos.x === 1) {
        op.mutationRecord = createMutationRecord();
        op.mutationRecord.beginMutation({ kind: 'block', cellKey: '1,64,0' });
        op.hasActiveWriteFence = () => true;
        return { status: 'unconfirmed', effects: FX.UNKNOWN, dispatch: 'sent', fencedCells: [pos] };
      }
      return { status: 'ok', effects: FX.CONFIRMED, dispatch: 'sent', broken: true };
    },
  );
  assert.deepEqual(seenCells, [1, 2]);
  assert.equal(cellRes.returned.sameErr, E.UNCONFIRMED_EFFECT);
  assert.equal(cellRes.returned.r2.broken, true);

  // Global cursorUnknown STILL blocks all subsequent writes.
  const cursorCalls = [];
  const cursorRes = await runner.run(
    `await mc.window({ action: 'click', slot: 0 });
     let err = null;
     try { await mc.dig({ pos: { x: 5, y: 64, z: 0 } }); } catch (e) { err = e.code; }
     return err;`,
    (id) => {
      cursorCalls.push(id);
      return { status: 'unconfirmed', effects: FX.UNKNOWN, cursorUnknown: true };
    },
  );
  assert.deepEqual(cursorCalls, ['mc.window']);
  assert.equal(cursorRes.returned, E.UNCONFIRMED_EFFECT);

  // 2b. Warm worker reuse on clean non-OK exits (BAD_ARGUMENT, OBJECTIVE_BLOCKED, clean runtime throw).
  const poolEngine = new ChildProcessEngine({ prewarm: true, maxJobsPerWorker: 10 });
  const poolRunner = new ScriptRunner({ engine: poolEngine, wallMs: 4000, overrideDir: null });
  t.after(() => poolRunner.close());
  await poolEngine.spare.readyPromise;
  const warmPid = poolEngine.spare.pid;

  // Clean BAD_ARGUMENT from RPC validation
  const hBadArg = poolRunner.start('await mc.dig({}); return 1;', () => ({}));
  assert.equal(hBadArg.pid, warmPid);
  const rBadArg = await hBadArg.done;
  await poolRunner.waitForHandoff();
  assert.equal(rBadArg.state, 'error');
  assert.equal(rBadArg.error.code, E.BAD_ARGUMENT);
  assert.equal(poolEngine.spare?.pid, warmPid, 'BAD_ARGUMENT exit must reuse warm worker instead of SIGKILL');

  // Clean OBJECTIVE_BLOCKED thrown by capability/playbook
  const hBlocked = poolRunner.start('await mc.observe({ what: "state" });', () => {
    throw new ContractError(E.OBJECTIVE_BLOCKED, 'no targets nearby');
  });
  assert.equal(hBlocked.pid, warmPid);
  const rBlocked = await hBlocked.done;
  await poolRunner.waitForHandoff();
  assert.equal(rBlocked.error.code, E.OBJECTIVE_BLOCKED);
  assert.equal(poolEngine.spare?.pid, warmPid, 'OBJECTIVE_BLOCKED exit must reuse warm worker instead of SIGKILL');

  // 2c. Uncaught script runtime error is distinguished from BAD_ARGUMENT without new ERROR_CODES.
  const hRuntime = poolRunner.start('const obj = null; return obj.foo;', () => ({}));
  assert.equal(hRuntime.pid, warmPid);
  const rRuntime = await hRuntime.done;
  await poolRunner.waitForHandoff();
  assert.equal(rRuntime.state, 'error');
  assert.equal(rRuntime.error.code, E.INTERNAL_ERROR);
  assert.equal(rRuntime.error.details?.kind, 'script_runtime_error');
  assert.equal(poolEngine.spare?.pid, warmPid, 'clean runtime throw without taint must reuse warm worker');

  // Subsequent OK job reuses the exact same warm worker PID with worker_reused=true.
  const hOk = poolRunner.start('return 42;', () => ({}));
  assert.equal(hOk.pid, warmPid);
  const rOk = await hOk.done;
  assert.deepEqual([rOk.state, rOk.returned, rOk.phases.worker_reused], ['ok', 42, true]);
});

test('Area 3: mc.use aim fallback, auto-equip held item, bucket drift tolerance, and isAlwaysEdible', async () => {
  const makeUseHarness = ({ blocks = {}, heldSlot = 36, slots = {}, food = 20 } = {}) => {
    const invSlots = new Array(46).fill(null);
    for (const [k, v] of Object.entries(slots)) invSlots[Number(k)] = v;
    const writes = [];
    const equipCalls = [];
    let activeHotbarIdx = heldSlot - 36;
    const bot = Object.assign(new EventEmitter(), {
      _client: Object.assign(new EventEmitter(), {
        write: (name, data) => { writes.push({ name, data }); return true; },
      }),
      entity: { position: v3(0.5, 64, 0.5), eyeHeight: 1.62, yaw: 0, pitch: 0, height: 1.8, onGround: true },
      game: { dimension: 'overworld', gameMode: 'survival' },
      health: 20,
      food,
      foodSaturation: 5,
      setQuickBarSlot: (idx) => { activeHotbarIdx = idx; },
      entities: {},
      currentWindow: null,
      inventory: { slots: invSlots },
      setControlState: () => {},
      lookAt: async () => {},
      look: async () => {},
      deactivateItem: () => {},
      activateItem: () => {},
      blockAt: (p) => {
        const k = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
        if (blocks[k]) return blocks[k];
        if (Math.floor(p.y) <= 63) return { name: 'stone', boundingBox: 'block', stateId: 1, position: v3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)) };
        return { name: 'air', boundingBox: 'empty', stateId: 0, position: v3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)) };
      },
      registry: mcData,
    });
    Object.defineProperties(bot, {
      quickBarSlot: { get: () => activeHotbarIdx, set: (v) => { activeHotbarIdx = v; }, enumerable: true },
      heldItem: { get: () => invSlots[36 + activeHotbarIdx] ?? null, enumerable: true },
    });
    const tv = new TerrainView(bot);
    const driver = Object.assign(new EventEmitter(), {
      epoch: 1,
      profile: { name: 'free' },
      data: mcData,
      blockPolicy: new BlockWritePolicy({ requireAuthorizedZones: false }),
      session: { bot, ended: false, slotReceipt: 1, shieldRaised: false, lastOpenedContainer: null },
      ledger: {
        seq: 1,
        windowGeneration: 0,
        inventoryStateStale: false,
        item: (slotIdx) => invSlots[slotIdx] ?? null,
        snapshotSlots: () => new Map(invSlots.map((v, i) => [i, v]).filter(([, v]) => v != null)),
      },
      terrain: () => tv,
      geometry: () => new WorldGeometry(tv),
      workPose: () => WorldGeometry.pose(bot.entity),
      workHit: (m, pos, b, o) => new WorldGeometry(tv).hit(m, WorldGeometry.pose(b.entity), pos, o),
      placeHit: (pos, b, allowSupport, sneak, witness, o) =>
        new WorldGeometry(tv).ready('place', WorldGeometry.pose(b.entity, { sneak }), pos, { ...o, allowSupport, witness, sneak }),
      rawBlock: (p) => bot.blockAt(p),
      observedBlock: (p) => bot.blockAt(p),
      blockAt: (p) => bot.blockAt(p),
      authoritativeCount: (name) => invSlots.filter((s) => s?.name === name).reduce((a, s) => a + (s.count ?? 1), 0),
      authoritativeInventorySeq: () => driver.ledger.seq,
      aimOnWire: async () => {},
      executePrepSteps: async (_op, steps) => {
        for (const step of steps) {
          if (step.op === 'equip' && step.item) {
            equipCalls.push(step.item);
            const foundIdx = invSlots.findIndex((s) => s?.name === step.item);
            if (foundIdx >= 36 && foundIdx <= 44) {
              activeHotbarIdx = foundIdx - 36;
              return { ok: true, mutated: true, dispatch: 'sent', effects: FX.CONFIRMED };
            }
            if (foundIdx >= 9 && foundIdx <= 35) {
              const cur = invSlots[36 + activeHotbarIdx];
              invSlots[36 + activeHotbarIdx] = invSlots[foundIdx];
              invSlots[foundIdx] = cur;
              return { ok: true, mutated: true, dispatch: 'sent', effects: FX.CONFIRMED };
            }
          }
        }
        return { ok: false, mutated: false, status: 'blocked', dispatch: 'notSent', effects: FX.CONFIRMED, reason: 'missing_item' };
      },
      operation: (_ctx, fn) =>
        fn(deriveOperationContext({ bot, epoch: 1, guard: () => {}, signal: new AbortController().signal, wait: (p) => p, mutationRecord: createMutationRecord() })),
    });
    driver.verifier = new PlacementVerifier(driver, { timeoutMs: 150 });
    driver.actionTxn = new ActionTxnManager({ body: driver, placementVerifier: driver.verifier, ledger: driver.ledger, defaultTimeoutMs: 100, settleMs: 30 });
    return { driver, bot, invSlots, writes, equipCalls };
  };

  // 3a. Auto-equip held item from hotbar/inventory instead of failing held_item_mismatch.
  {
    const { driver, equipCalls, invSlots } = makeUseHarness({
      slots: { 36: { name: 'iron_pickaxe', count: 1 }, 38: { name: 'cobblestone', count: 8 } },
    });
    const placeP = executeUse(driver, {
      via: 'block',
      held: 'cobblestone',
      aim: { pos: pt(1, 63, 0), normal: { x: 0, y: 1, z: 0 } },
      want: { block: 'cobblestone' },
      timeoutMs: 120,
    });
    setTimeout(() => {
      invSlots[38] = { name: 'cobblestone', count: 7 };
      driver.ledger.seq++;
      driver.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: pt(1, 64, 0), state: 'cobblestone', stateId: mcData.blocksByName.cobblestone.defaultState, properties: {} });
    }, 10);
    const res = await placeP;
    assert.deepEqual(equipCalls, ['cobblestone']);
    assert.equal(res.status, 'ok', `placeP failed: ${JSON.stringify(res)}`);
    assert.equal(res.effects, FX.CONFIRMED);
  }

  // 3b. beforeSend raycast recheck accepts another valid face on the same targetPos instead of aborting with aim_mismatch.
  {
    const { driver } = makeUseHarness({
      blocks: {
        '1,64,0': { name: 'lever', boundingBox: 'empty', stateId: 10, position: v3(1, 64, 0), getProperties: () => ({ face: 'floor', facing: 'north', powered: false }) },
      },
    });
    let hitCalls = 0;
    const origHit = driver.workHit.bind(driver);
    driver.workHit = (m, pos, b, o) => {
      hitCalls++;
      // First call returns normal (-1,0,0), second call (beforeSend recheck) returns null for locked (-1,0,0) but succeeds when normal is omitted!
      if (hitCalls === 1) return { point: { x: 1.0, y: 64.5, z: 0.5 }, normal: { x: -1, y: 0, z: 0 }, delta: { x: 0, y: 0.5, z: 0.5 } };
      if (o?.normal && o.normal.x === -1) return null;
      return { point: { x: 1.5, y: 64.5, z: 0.5 }, normal: { x: 0, y: 1, z: 0 }, delta: { x: 0.5, y: 0.5, z: 0.5 } };
    };
    const leverP = executeUse(driver, {
      via: 'block',
      aim: { pos: pt(1, 64, 0), normal: { x: -1, y: 0, z: 0 } },
      timeoutMs: 120,
    });
    setTimeout(() => {
      driver.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: pt(1, 64, 0), state: 'lever', stateId: 11, properties: { powered: true } });
    }, 10);
    const res = await leverP;
    assert.equal(res.status, 'ok');
    assert.equal(res.effects, FX.CONFIRMED);
    void origHit;
  }

  // 3c. isAlwaysEdible (chorus_fruit, golden_apple, milk_bucket, potion) NOT blocked at food=20; regular food still blocked.
  for (const item of ['golden_apple', 'enchanted_golden_apple', 'chorus_fruit', 'milk_bucket', 'potion']) {
    const { driver, invSlots } = makeUseHarness({
      slots: { 36: { name: item, count: 2 } },
      food: 20,
    });
    const useP = executeUse(driver, { via: 'held', held: item, gesture: 'hold', holdMs: 80, timeoutMs: 120 });
    setTimeout(() => {
      invSlots[36] = item === 'milk_bucket' ? { name: 'bucket', count: 1 } : item === 'potion' ? { name: 'glass_bottle', count: 1 } : { name: item, count: 1 };
      driver.ledger.seq++;
      driver.emit('serverInventory', { epoch: 1, dimension: 'overworld', seq: driver.ledger.seq });
    }, 10);
    const res = await useP;
    assert.notEqual(res.reason, 'already_full_food', `${item} must not be blocked at full food`);
    assert.equal(res.status, 'ok', `${item} should succeed at full food`);
  }
  {
    const { driver } = makeUseHarness({ slots: { 36: { name: 'cooked_beef', count: 2 } }, food: 20 });
    const fullBeef = await executeUse(driver, { via: 'held', held: 'cooked_beef', gesture: 'hold', holdMs: 80, timeoutMs: 120 });
    assert.equal(fullBeef.status, 'blocked');
    assert.equal(fullBeef.reason, 'already_full_food');
  }

  // 3d. Bucket scoop tolerates slight rawPoint drift near voxel edge instead of aim_mismatch.
  {
    const { driver, invSlots } = makeUseHarness({
      blocks: {
        '1,64,0': { name: 'water', boundingBox: 'empty', stateId: mcData.blocksByName.water.defaultState, metadata: 0, position: v3(1, 64, 0), getProperties: () => ({ level: 0 }) },
      },
      slots: { 36: { name: 'bucket', count: 1 } },
    });
    const scoopP = executeUse(driver, {
      via: 'held',
      held: 'bucket',
      aim: { fluidSource: pt(1, 64, 0), point: { x: 0.92, y: 64.9, z: 0.5 } },
      timeoutMs: 120,
    });
    setTimeout(() => {
      invSlots[36] = { name: 'water_bucket', count: 1 };
      driver.ledger.seq++;
      driver.emit('serverInventory', { epoch: 1, dimension: 'overworld', seq: driver.ledger.seq });
      driver.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: pt(1, 64, 0), state: 'air', stateId: 0, properties: {} });
    }, 10);
    const res = await scoopP;
    assert.equal(res.status, 'ok');
    assert.equal(res.effects, FX.CONFIRMED);
  }
});

test('Area 4: Soft-recoverable BODY_DIRTY, accurate revoke reasons, non-freezing FIFO queue, and transient blocker local retries', async (t) => {
  // 4a. ActionArbiter performs one fast soft-reset retry before marking dirty when connection is live.
  {
    let stopCalls = 0;
    const body = {
      epoch: 1,
      stopControls: () => {
        stopCalls++;
        return stopCalls === 1 ? false : true;
      },
      releaseControlKeys: () => true,
    };
    const arbiter = new ActionArbiter(body, { cleanupMs: 40 });
    const lease = arbiter.acquire('soft-reset', 1);
    await arbiter.revoke(lease);
    assert.equal(stopCalls, 2);
    assert.equal(arbiter.dirty, false);
    const next = arbiter.acquire('after-soft-reset', 1);
    arbiter.release(next);
  }

  // 4b. JobQueueManager does not label BAD_ARGUMENT / TIMEOUT / OBJECTIVE_BLOCKED as PHYSICAL_FAILURE,
  //     and does NOT auto-pause FIFO queue on soft OBJECTIVE_BLOCKED without unknown effects.
  {
    const body = new FakeBodyAdapter({ position: pt(0.5, 64, 0.5) });
    const launched = [];
    const runner = {
      start(code) {
        const d = Promise.withResolvers();
        launched.push({ code, d });
        return { pid: 100 + launched.length, done: d.promise, stop: () => d.resolve({ state: 'stopped', effects: FX.CONFIRMED }) };
      },
    };
    const core = new DaemonCore({
      body,
      runner,
      owners: new OwnerRegistry({ owners: ['Alex'] }),
      ambientChat: false,
      tracePath: null,
      metricsPath: null,
      memoryDir: null,
      syncWaitMs: 5,
    });
    t.after(() => core.close());
    await core.call('connect', { profile: 'local' });

    const revokeReasons = [];
    const origRevoke = core.arbiter.revoke.bind(core.arbiter);
    core.arbiter.revoke = (lease, opts = {}) => {
      revokeReasons.push(opts.reason);
      return origRevoke(lease, opts);
    };

    // BAD_ARGUMENT and TIMEOUT revoke reasons must NOT be PHYSICAL_FAILURE.
    const jBad = await core.call('run_script', { code: 'bad', request_id: 'r-bad' });
    launched.at(-1).d.resolve({ state: 'error', effects: FX.CONFIRMED, error: { code: E.BAD_ARGUMENT, message: 'bad arg', retryable: false } });
    await core.jobs.get(jBad.job_id).done;

    const jTo = await core.call('run_script', { code: 'to', request_id: 'r-to' });
    launched.at(-1).d.resolve({ state: 'error', effects: FX.CONFIRMED, error: { code: E.TIMEOUT, message: 'timed out', retryable: true } });
    await core.jobs.get(jTo.job_id).done;

    assert.ok(!revokeReasons.includes(REVOKE_REASONS.PHYSICAL_FAILURE), `Unexpected PHYSICAL_FAILURE in ${JSON.stringify(revokeReasons)}`);
    assert.ok(revokeReasons.includes(REVOKE_REASONS.TIMEOUT));

    // Soft OBJECTIVE_BLOCKED with FX.CONFIRMED must NOT freeze FIFO queue; next queued job runs automatically.
    const jSoft = await core.call('run_script', { code: 'soft-block', request_id: 'r-soft' });
    const jNext = await core.call('run_script', { code: 'after-soft', request_id: 'r-next' });
    launched.at(-1).d.resolve({
      state: 'error',
      effects: FX.CONFIRMED,
      error: { code: E.OBJECTIVE_BLOCKED, message: 'blocked', retryable: false },
      returned: { status: 'escalate', reason: 'no_targets_found' },
    });
    await core.jobs.get(jSoft.job_id).done;
    await delay(20);
    assert.equal(core.status().queue_paused, false);
    assert.equal(launched.at(-1).code, 'after-soft');
    launched.at(-1).d.resolve({ state: 'ok', effects: FX.CONFIRMED, returned: 'continued' });
    const nextReceipt = await core.jobs.get(jNext.job_id).done;
    assert.equal(nextReceipt.returned, 'continued');
  }

  // 4c. MissionSupervisor retries transient physical blockers (search_budget, move_timeout, aim_mismatch) 1-2x before OBJECTIVE_BLOCKED.
  for (const transientReason of ['search_budget', 'move_timeout', 'aim_mismatch']) {
    let attempts = 0;
    const retryCtxs = [];
    const sup = new MissionSupervisor({
      getRunner: () => ({
        async run(opts) {
          attempts++;
          retryCtxs.push(opts.runtimeCtx?.mission?.transientRetry ?? null);
          if (attempts <= 2) {
            return { state: 'ok', effects: FX.CONFIRMED, api_calls: 1, returned: { status: 'blocked', reason: transientReason, remaining: 1 } };
          }
          return { state: 'ok', effects: FX.CONFIRMED, api_calls: 1, returned: { status: 'ok', confirmed: 1, remaining: 0 } };
        },
      }),
      getBody: () => ({
        epoch: 1,
        snapshot: () => ({ health: 20, food: 20, emptySlots: 10, yaw: 0, pos: pt(0), dimension: 'overworld', inventory: {} }),
        toolSnapshot: () => ({}),
        worldQuery: () => ({ sectionRev: 1 }),
      }),
      getPolicy: () => ({}),
    });
    const res = await sup.start({ playbook: 'gather', params: { item: 'coal', net_gain: 1 } }, { dispatch: async () => ({}) }).done;
    assert.equal(res.state, 'ok', `${transientReason} should recover within 2 local retries`);
    assert.equal(attempts, 3);
    assert.deepEqual(retryCtxs.map((c) => c?.attempt ?? 0), [0, 1, 2]);
  }

  // Exhausting all 2 transient retries escalates cleanly to OBJECTIVE_BLOCKED with the real reason.
  {
    let attempts = 0;
    const sup = new MissionSupervisor({
      getRunner: () => ({
        async run() {
          attempts++;
          return { state: 'ok', effects: FX.CONFIRMED, api_calls: 1, returned: { status: 'blocked', reason: 'search_budget', remaining: 1 } };
        },
      }),
      getBody: () => ({
        epoch: 1,
        snapshot: () => ({ health: 20, food: 20, emptySlots: 10, yaw: 0, pos: pt(0), dimension: 'overworld', inventory: {} }),
        toolSnapshot: () => ({}),
        worldQuery: () => ({ sectionRev: 1 }),
      }),
      getPolicy: () => ({}),
    });
    const res = await sup.start({ playbook: 'gather', params: { item: 'coal', net_gain: 1 } }, { dispatch: async () => ({}) }).done;
    assert.equal(attempts, 3);
    assert.equal(res.state, 'error');
    assert.equal(res.error?.code, E.OBJECTIVE_BLOCKED);
    assert.equal(res.returned?.reason, 'search_budget');
  }

  // 4d. Wave 1C: transient paused_by_reflex retries even when playbook returns status === 'escalate'.
  {
    let attempts = 0;
    const sup = new MissionSupervisor({
      getRunner: () => ({
        async run() {
          attempts++;
          if (attempts === 1) {
            return { state: 'ok', effects: FX.CONFIRMED, api_calls: 1, returned: { status: 'escalate', reason: 'paused_by_reflex', remaining: 1 } };
          }
          return { state: 'ok', effects: FX.CONFIRMED, api_calls: 1, returned: { status: 'ok', confirmed: 1, remaining: 0 } };
        },
      }),
      getBody: () => ({
        epoch: 1,
        snapshot: () => ({ health: 20, food: 20, emptySlots: 10, yaw: 0, pos: pt(0), dimension: 'overworld', inventory: {} }),
        toolSnapshot: () => ({}),
        worldQuery: () => ({ sectionRev: 1 }),
      }),
      getPolicy: () => ({}),
    });
    const res = await sup.start({ playbook: 'gather', params: { item: 'coal', net_gain: 1 } }, { dispatch: async () => ({}) }).done;
    assert.equal(res.state, 'ok', 'paused_by_reflex with status=escalate must still retry and recover');
    assert.equal(attempts, 2);
  }
});
