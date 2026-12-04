import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../dist/contracts/index.js';
import { ActionTxnManager, createMutationRecord, deriveOperationContext } from '../../dist/body/action-txn.js';
import { PlacementVerifier } from '../../dist/body/placement-verifier.js';
import { abortable } from '../../dist/body/world/driver-helpers.js';
import { executeBlockUse } from '../../dist/body/v5/use/block-and-entity-use.js';
import { digAndPlaceDriverMethods } from '../../dist/body/v5/dig-and-place-driver.js';
import { executeDrop } from '../../dist/body/v5/control-executor.js';
import { inferCraftingResultSlot, executeWindow } from '../../dist/body/v5/window-executor.js';
import { installDig763 } from '../../dist/body/protocol/dig-763.js';
import { shouldInvalidateContainerMemory } from '../../dist/body/protocol/bot-event-bridge.js';
import { windowTransportMethods } from '../../dist/body/inventory/window-transport.js';
import { TerrainView } from '../../dist/body/navigation/terrain.js';
import { WorldGeometry } from '../../dist/body/navigation/work-geometry.js';

// ---------------------------------------------------------------------------
// #14: Bed interaction observed.slept missed -> reports effects: "unknown"
// ---------------------------------------------------------------------------
test('#14 | ActionTxn open-path recognizes observed.slept and block-and-entity-use watches both bed halves with sleep match', async () => {
  // Part A: ActionTxn without explicit match should treat observed.slept as relevant confirmed diff
  const rawBot = Object.assign(new EventEmitter(), { game: { dimension: 'overworld' } });
  const body = Object.assign(new EventEmitter(), {
    epoch: 1,
    bot: rawBot,
    session: { bot: rawBot },
    dimension: () => 'overworld',
  });
  const mgr = new ActionTxnManager({ body, defaultTimeoutMs: 400, settleMs: 60 });
  const openRes = await mgr.run(
    { epoch: 1, dimension: 'overworld', trackSleep: true, timeoutMs: 300 },
    () => {
      setImmediate(() => rawBot.emit('sleep'));
    }
  );
  assert.equal(openRes.effects, FX.CONFIRMED, 'open-path ActionTxn must confirm when observed.slept becomes true');
  assert.equal(openRes.observed?.slept, true);

  // Part B: executeBlockUse for a bed must pass explicit match matching obs.slept AND watch both bed head & foot
  const bedFoot = { x: 5, y: 64, z: 5 };
  const bedHead = { x: 5, y: 64, z: 4 };
  const terrain = new TerrainView({
    blockAt: (p) => {
      const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
      if (x === 5 && y === 64 && z === 5) return { name: 'red_bed', stateId: 101, properties: { part: 'foot', facing: 'north', occupied: false } };
      if (x === 5 && y === 64 && z === 4) return { name: 'red_bed', stateId: 102, properties: { part: 'head', facing: 'north', occupied: false } };
      return y <= 63 ? { name: 'stone', stateId: 1 } : { name: 'air', stateId: 0 };
    },
  });

  const capturedTxnSpecs = [];
  const writtenPackets = [];
  const mockBot = Object.assign(new EventEmitter(), {
    entity: {
      position: { x: 5.5, y: 64, z: 4.5, offset(dx, dy, dz) { return { x: this.x + dx, y: this.y + dy, z: this.z + dz }; } },
      yaw: 0,
      pitch: 0,
      height: 1.8,
      onGround: true,
    },
    game: { dimension: 'overworld' },
    heldItem: null,
    quickBarSlot: 0,
    currentWindow: null,
    _client: Object.assign(new EventEmitter(), {
      write: (name, payload) => { writtenPackets.push({ name, payload }); },
    }),
    setControlState: () => {},
  });

  const fakeDriver = {
    epoch: 1,
    data: { blocksByName: {}, itemsByName: {} },
    session: { bot: mockBot, lastOpenedContainer: null },
    terrain: () => terrain,
    geometry: () => new WorldGeometry(terrain),
    workPose: () => WorldGeometry.pose(mockBot.entity),
    bedWorks: () => true,
    aimOnWire: async () => {},
    authoritativeCount: () => 0,
    authoritativeItems: () => [],
    ensureSneak: async () => {},
    actionTxn: {
      run: async (spec, sendFn) => {
        capturedTxnSpecs.push(spec);
        await spec.beforeSend?.();
        await sendFn();
        // Simulate server confirming sleep via observed.slept without block change on targetPos
        const obs = {
          slept: true,
          changedBlocks: [],
          changedSlots: [],
          windowOpened: null,
          vitalsDelta: null,
          entityDelta: null,
        };
        const matchOk = typeof spec.match === 'function' ? Boolean(spec.match(obs)) : false;
        assert.equal(matchOk, true, 'isBedUse must supply an explicit match function accepting obs.slept');
        return {
          dispatch: 'sent',
          effects: FX.CONFIRMED,
          goalMet: true,
          observed: obs,
          missingEvidence: [],
          fencedCells: [],
        };
      },
    },
  };

  const ac = new AbortController();
  const op = deriveOperationContext({
    bot: mockBot,
    epoch: 1,
    signal: ac.signal,
    guard: () => {},
    wait: (p) => p,
    mutationRecord: createMutationRecord(),
  });

  const useRes = await executeBlockUse(fakeDriver, op, {
    args: { via: 'block', aim: { pos: bedFoot, normal: { x: 0, y: 1, z: 0 }, cursor: { x: 0.5, y: 0.5625, z: 0.5 } }, autoApproach: false },
    want: {},
    aim: { pos: bedFoot, normal: { x: 0, y: 1, z: 0 }, cursor: { x: 0.5, y: 0.5625, z: 0.5 } },
    handWire: 0,
    explicitPosture: false,
    posture: 'stand',
    autoApproach: false,
    approachTimeoutMs: 500,
    terrain,
    activeSlot: 36,
    ledgerHeld: null,
    liveHeld: null,
    heldName: null,
    dimension: 'overworld',
    timeoutMs: 1000,
    authUse: () => null,
    authWrite: () => null,
  });

  assert.equal(useRes.effects, FX.CONFIRMED);
  assert.equal(capturedTxnSpecs.length, 1);
  const watchKeys = (capturedTxnSpecs[0].watchCells ?? []).map((c) => `${c.x},${c.y},${c.z}`);
  assert.ok(watchKeys.includes('5,64,5'), `watchCells must include bed foot 5,64,5, got ${watchKeys}`);
  assert.ok(watchKeys.includes('5,64,4'), `watchCells must include bed head 5,64,4, got ${watchKeys}`);
});

// ---------------------------------------------------------------------------
// #15: verifyDig Promise.race swallows aborted_clean & cutBlock overwrites FX.UNKNOWN
// ---------------------------------------------------------------------------
test('#15 | verifyDig awaits aborted_clean rejection on signal abort and cutBlock preserves FX.CONFIRMED', async () => {
  const pos = { x: 3, y: 64, z: 3 };
  const body = Object.assign(new EventEmitter(), {
    epoch: 1,
    dimension: () => 'overworld',
    authoritativeInventorySeq: () => 0,
    authoritativeCount: () => 0,
  });
  const verifier = new PlacementVerifier(body, { timeoutMs: 300, digConfirmTimeoutMs: 300 });
  const mutationRecord = createMutationRecord();
  const ac = new AbortController();

  // Simulate dig-763 rejecting with aborted_clean on the microtask right after signal aborts
  const send = () => new Promise((_, reject) => {
    ac.signal.addEventListener('abort', () => {
      queueMicrotask(() => {
        reject(new ContractError(E.INTERRUPTED, 'Digging aborted cleanly before finish.', {
          details: {
            dispatch: 'sent',
            effects: FX.CONFIRMED,
            reason: 'aborted_clean',
            pos,
          },
        }));
      });
    }, { once: true });
  });

  const digPromise = verifier.verifyDig(
    { epoch: 1, pos, prevStateId: 10, signal: ac.signal, mutationRecord },
    send
  );

  // Abort after verifyDig has attached its expired listener and entered Promise.race
  await new Promise((r) => setTimeout(r, 5));
  ac.abort(new ContractError(E.INTERRUPTED, 'Preempted by reflex'));

  let caught = null;
  try {
    await digPromise;
  } catch (err) {
    caught = err;
  }

  assert.ok(caught, 'verifyDig must reject with the aborted_clean error');
  assert.equal(caught.details?.effects, FX.CONFIRMED, 'verifyDig must preserve FX.CONFIRMED for aborted_clean');
  assert.equal(caught.details?.reason, 'aborted_clean', 'verifyDig must preserve reason aborted_clean');
  assert.equal(verifier.uncertainCells.size, 0, 'verifyDig must NOT hold a write fence after aborted_clean');
  assert.equal(mutationRecord.summary().pendingCount, 0, 'mutation must be rejected cleanly, not left pending');

  // Part B: cutBlock must NOT overwrite aborted_clean + FX.CONFIRMED with FX.UNKNOWN
  const ac2 = new AbortController();
  const block = { name: 'stone', stateId: 10, position: { x: 3, y: 64, z: 3 }, canHarvest: () => true };
  const mockBot = {
    dig763: true,
    heldItem: { name: 'iron_pickaxe', type: 1 },
    quickBarSlot: 0,
    entity: { position: { x: 2.5, y: 64, z: 3.5 }, yaw: 0, pitch: 0 },
    registry: { blocksByName: { stone: { diggable: true, harvestTools: { 1: true } } } },
    dig: async () => {
      ac2.abort(new ContractError(E.INTERRUPTED, 'Reflex preempt'));
      throw new ContractError(E.INTERRUPTED, 'Digging aborted cleanly before finish.', {
        details: { dispatch: 'sent', effects: FX.CONFIRMED, reason: 'aborted_clean', pos },
      });
    },
    lookAt: async () => {},
    stopDigging: () => {},
  };

  const terrainStub = {
    at: () => ({ name: 'stone', stateId: 10, loaded: true }),
    withoutWriteFences: () => terrainStub,
  };
  const host = {
    ...digAndPlaceDriverMethods,
    epoch: 1,
    session: { bot: mockBot, activeDigKeys: new Map(), foregroundAnchors: [] },
    data: { blockLoot: { stone: { drops: [{ item: 'cobblestone' }] } } },
    terrain: () => terrainStub,
    rawBlock: () => block,
    prepareMining: async () => {},
    _quoteDigTarget: () => ({ ok: true }),
    digSafetyQuote: () => ({ safe: true }),
    workWitness: () => ({ ok: true, witness: { hit: { pos, normal: { x: -1, y: 0, z: 0 }, point: { x: 3, y: 64.5, z: 3.5 } } } }),
    miningChoice: () => ({ ok: true, tool: { name: 'iron_pickaxe', slot: 36 } }),
    equip: async () => {},
    aimOnWire: async () => {},
    authoritativeItems: () => [{ slot: 36, name: 'iron_pickaxe', type: 1, count: 1 }],
    coupledDigCells: () => [pos],
    recordForegroundAnchor: () => {},
    dimension: () => 'overworld',
  };

  const op2 = deriveOperationContext({
    bot: mockBot,
    epoch: 1,
    signal: ac2.signal,
    guard: () => {},
    wait: (p) => abortable(p, ac2.signal),
    mutationRecord: createMutationRecord(),
  });

  const verifier2 = new PlacementVerifier(
    Object.assign(new EventEmitter(), { epoch: 1, dimension: () => 'overworld', authoritativeInventorySeq: () => 0, authoritativeCount: () => 0 }),
    { timeoutMs: 300, digConfirmTimeoutMs: 300 }
  );

  let cutErr = null;
  try {
    await host.cutBlock(block, pos, op2, () => {}, verifier2, {});
  } catch (err) {
    cutErr = err;
  }
  assert.ok(cutErr, 'cutBlock must reject when aborted');
  assert.equal(cutErr.details?.effects, FX.CONFIRMED, 'cutBlock must preserve FX.CONFIRMED on aborted_clean');
  assert.equal(cutErr.details?.reason, 'aborted_clean', 'cutBlock must preserve reason aborted_clean');
});

// ---------------------------------------------------------------------------
// #17: Multi-slot discard downgrades to FX.PARTIAL & stepAway: false broken
// ---------------------------------------------------------------------------
test('#17 | multi-slot discard returns FX.UNKNOWN on !clickSynced and honors stepAway: false when auto: true', async () => {
  const makeDiscardFixture = ({ syncResponses, args, fullBag = false }) => {
    const dispatchedClicks = [];
    const navCalls = [];
    const slots = new Map([
      [9, { name: 'cobblestone', count: 32 }],
      [10, { name: 'cobblestone', count: 32 }],
    ]);
    if (fullBag) {
      for (let i = 11; i <= 44; i++) {
        slots.set(i, { name: 'iron_ingot', count: 64 });
      }
      slots.set(9, { name: 'cobblestone', count: 32 });
      slots.set(10, { name: 'iron_ingot', count: 64 });
    }
    let slotReceipt = 1;
    let syncIdx = 0;

    const mockBot = Object.assign(new EventEmitter(), {
      entity: {
        position: { x: 0.5, y: 64, z: 0.5 },
        yaw: 0,
        pitch: 0,
        height: 1.8,
        onGround: true,
      },
      inventory: { id: 0, slots: Array(46).fill(null) },
      currentWindow: null,
      entities: {},
      clickWindow: () => Promise.resolve(),
      lookAt: async () => {},
      setControlState: () => {},
    });

    const s = {
      bot: mockBot,
      slotReceipt,
      excludedDropIds: new Set(),
      trackedDrops: new Map(),
      activeWrite: null,
    };

    const driver = Object.assign(new EventEmitter(), {
      epoch: 1,
      session: s,
      data: { itemsByName: { cobblestone: { stackSize: 64 }, iron_ingot: { stackSize: 64 } } },
      ledger: {
        slots,
        windowGeneration: 1,
        inventoryStateStale: false,
      },
      terrain: () => new TerrainView({
        blockAt: (p) => (Math.floor(p.y) <= 63 ? { name: 'stone' } : { name: 'air' }),
      }),
      authoritativeItems: () => [...slots.entries()].map(([slot, st]) => ({ slot, ...st })),
      authoritativeCount: (name) => [...slots.values()].filter((st) => st?.name === name).reduce((a, b) => a + b.count, 0),
      inventoryReady: async () => true,
      inventoryWindow: () => ({
        player: true,
        valid: () => true,
        initialized: () => true,
        cursor: () => null,
        slot: (idx) => slots.get(idx) ?? null,
      }),
      _dispatchRawWindowClick: async (_scope, slotIdx, button, mode, onSend) => {
        dispatchedClicks.push({ slotIdx, button, mode });
        onSend?.();
        s.slotReceipt++;
        if (slotIdx === 9) slots.delete(9);
        if (slotIdx === 10 && syncResponses[syncIdx] !== false) slots.delete(10);
      },
      inventoryEvidence: async () => {
        const res = syncResponses[syncIdx] ?? true;
        syncIdx++;
        return res;
      },
      inventoryWaitMs: (_op, ms) => ms,
      aimOnWire: async () => {},
      lookAt: async () => {},
      runNavigation: async (...navArgs) => {
        navCalls.push(navArgs);
        return { reached: true };
      },
      waitForCondition: async () => true,
      operation: async (ctx, fn) => {
        const ac = new AbortController();
        const op = deriveOperationContext({
          bot: mockBot,
          epoch: 1,
          signal: ac.signal,
          guard: () => {},
          wait: (p) => p,
          mutationRecord: createMutationRecord(),
          ...ctx,
        });
        return fn(op);
      },
    });

    return { driver, dispatchedClicks, navCalls, args };
  };

  // Case A: Slot 1 syncs, slot 2 fails !clickSynced while scope.valid() === true
  const fixA = makeDiscardFixture({
    syncResponses: [true, false],
    args: { item: 'cobblestone', count: 64, throwAim: { yaw: 0, pitch: 0 }, stepAway: false },
  });
  const resA = await executeDrop(fixA.driver, fixA.args, {});
  assert.equal(resA.status, 'unconfirmed', 'must NOT downgrade to status: partial when second slot is unconfirmed');
  assert.equal(resA.effects, FX.UNKNOWN, 'must report FX.UNKNOWN when any sent discard click fails confirmation');
  assert.equal(resA.reason, 'discard_unconfirmed');
  assert.equal(resA.confirmedCount, 32, 'must include confirmedCount for reconciliation');

  // Case B: Slot 1 fails !clickSynced while scope.valid() === true -> must abort immediately without touching slot 2
  const fixB = makeDiscardFixture({
    syncResponses: [false, true],
    args: { item: 'cobblestone', count: 64, throwAim: { yaw: 0, pitch: 0 }, stepAway: false },
  });
  const resB = await executeDrop(fixB.driver, fixB.args, {});
  assert.equal(resB.status, 'unconfirmed');
  assert.equal(resB.effects, FX.UNKNOWN);
  assert.equal(resB.reason, 'discard_unconfirmed');
  assert.equal(resB.confirmedCount, 0);
  assert.equal(fixB.dispatchedClicks.some((c) => c.slotIdx === 10), false, 'must abort loop immediately and not send clicks for slot 10');

  // Case C: auto: true + stepAway: false must NOT trigger runNavigation stepAway
  const fixC = makeDiscardFixture({
    syncResponses: [true],
    fullBag: true,
    args: { auto: true, stepAway: false },
  });
  await executeDrop(fixC.driver, fixC.args, {});
  assert.equal(fixC.navCalls.length, 0, 'stepAway: false must suppress step-away navigation even when auto: true');
});

// ---------------------------------------------------------------------------
// #18: action-txn.ts passes string key Set to captureBlocks
// ---------------------------------------------------------------------------
test('#18 | ActionTxn passes coordinate objects (not string keys) to captureBlocks and detects rollback on independent targetCells', async () => {
  const blockAtArgs = [];
  const rawBot = Object.assign(new EventEmitter(), { game: { dimension: 'overworld' } });
  const body = Object.assign(new EventEmitter(), {
    epoch: 1,
    bot: rawBot,
    session: { bot: rawBot },
    dimension: () => 'overworld',
    observedBlock: (pos) => {
      blockAtArgs.push(pos);
      if (pos && pos.x === 10 && pos.y === 64 && pos.z === 20) {
        return { rawName: 'dirt', stateId: 9, properties: {} };
      }
      return { rawName: 'air', stateId: 0, properties: {} };
    },
  });

  const mgr = new ActionTxnManager({ body, defaultTimeoutMs: 300, settleMs: 60, graceMs: 20 });
  const res = await mgr.run(
    {
      epoch: 1,
      dimension: 'overworld',
      targetCells: [{ x: 10, y: 64, z: 20, expectedStates: ['farmland'] }],
      match: (obs) => obs.changedBlocks.some((b) => b.afterState === 'farmland'),
      timeoutMs: 250,
    },
    () => {
      // Server immediately echoes back the pre-send dirt state (no-op server rejection/rollback)
      setImmediate(() => {
        body.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: { x: 10, y: 64, z: 20 }, rawName: 'dirt', state: 'dirt', stateId: 9, properties: {} });
      });
    }
  );

  assert.ok(blockAtArgs.length > 0, 'captureBlocks must query observedBlock');
  for (const arg of blockAtArgs) {
    assert.equal(typeof arg, 'object', `captureBlocks must never pass string key "${arg}" to observedBlock`);
    assert.ok(Number.isSafeInteger(arg.x) && Number.isSafeInteger(arg.y) && Number.isSafeInteger(arg.z));
  }
  assert.equal(res.effects, FX.CONFIRMED, 'rollback back to pre-send dirt baseline should be recognized as clean rejection');
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'rejected_by_server');
});

// ---------------------------------------------------------------------------
// SF1: inferCraftingResultSlot MC 1.20.1 smithing + place_recipe take mutationRecord
// ---------------------------------------------------------------------------
test('SF1 | inferCraftingResultSlot handles 1.20.1 smithing slot 3 and place_recipe records mutation on result take', async () => {
  assert.equal(inferCraftingResultSlot({ type: 'minecraft:smithing', inventoryStart: 4 }, false), 3);
  assert.equal(inferCraftingResultSlot({ type: 'minecraft:smithing', inventoryStart: 3 }, false), 2);

  // place_recipe take result records beginMutation / confirmMutation
  const mutationRecord = createMutationRecord();
  const winSlots = Array(46).fill(null);
  winSlots[0] = { name: 'oak_planks', count: 4 };
  winSlots[10] = { name: 'oak_log', count: 2 };
  const s = { slotReceipt: 1 };
  const mockBot = {
    currentWindow: { id: 5, type: 'minecraft:crafting', inventoryStart: 10, slots: winSlots },
    inventory: { id: 0, slots: Array(46).fill(null) },
    clickWindow: (slot) => {
      if (slot === 0) {
        s.slotReceipt++;
        winSlots[0] = null;
        winSlots[10] = { name: 'oak_log', count: 1 };
        winSlots[11] = { name: 'oak_planks', count: 4 };
      }
      return Promise.resolve();
    },
  };
  const driver = {
    epoch: 1,
    session: s,
    data: { itemsByName: { oak_log: { stackSize: 64 }, oak_planks: { stackSize: 64 } } },
    ledger: { windowGeneration: 1 },
    inventoryReady: async () => true,
    inventoryWindow: () => ({
      player: false,
      window: mockBot.currentWindow,
      valid: () => true,
      initialized: () => true,
      cursor: () => null,
      slot: (idx) => winSlots[idx] ?? null,
    }),
    moveInventoryStack: async () => {},
    inventoryMove: async () => {},
    inventoryEvidence: async (_scope, pred) => pred(),
    inventoryWaitMs: (_op, ms) => ms,
    operation: async (_ctx, fn) => {
      const ac = new AbortController();
      const op = deriveOperationContext({
        bot: mockBot,
        epoch: 1,
        signal: ac.signal,
        guard: () => {},
        wait: (p) => p,
        mutationRecord,
      });
      return fn(op);
    },
  };

  const res = await executeWindow(driver, {
    action: 'place_recipe',
    item: 'oak_planks',
    count: 1,
    recipe: ['oak_log', null, null, null, null, null, null, null, null],
  }, {});
  assert.equal(res.status, 'ok');
  const summary = mutationRecord.summary();
  assert.ok(summary.confirmedCount >= 1, `place_recipe take must record and confirm mutation, got ${JSON.stringify(summary)}`);
});

// ---------------------------------------------------------------------------
// SF2: ActionTxn onLifecycle listens for end / kicked / error
// ---------------------------------------------------------------------------
test('SF2 | ActionTxn immediately invalidates scope on lifecycle end/kicked/error without stalling', async () => {
  for (const evType of ['end', 'kicked', 'error']) {
    const rawBot = Object.assign(new EventEmitter(), { game: { dimension: 'overworld' } });
    const body = Object.assign(new EventEmitter(), {
      epoch: 1,
      bot: rawBot,
      session: { bot: rawBot },
      dimension: () => 'overworld',
    });
    const mgr = new ActionTxnManager({ body, defaultTimeoutMs: 5000, settleMs: 100 });
    const t0 = Date.now();
    const res = await mgr.run(
      { epoch: 1, dimension: 'overworld', timeoutMs: 5000, match: () => false },
      () => {
        setTimeout(() => body.emit('lifecycle', { type: evType }), 15);
      }
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1000, `lifecycle ${evType} must settle fast, took ${elapsed}ms`);
    assert.equal(res.effects, FX.UNKNOWN);
    assert.equal(res.reason, 'disconnected');
  }
});

// ---------------------------------------------------------------------------
// SF3: dig-763 async prepare cancellation, digAt abort listener leak, place softYieldSignal object/string reason
// ---------------------------------------------------------------------------
test('SF3 | dig-763 cancels async prepare on abort, digAt removes collect:false abort listener, and place handles non-Error softYieldSignal.reason', async () => {
  // Part A: dig-763 async prepare cancellation when forceLook is true
  const packets = [];
  let resolveLook;
  const mockBot = Object.assign(new EventEmitter(), {
    entity: { position: { x: 0.5, y: 64, z: 0.5, offset(dx, dy, dz) { return { x: this.x + dx, y: this.y + dy, z: this.z + dz }; } }, yaw: 0, pitch: 0, height: 1.8, onGround: true },
    game: { dimension: 'overworld' },
    _client: Object.assign(new EventEmitter(), {
      write: (name, payload) => { packets.push({ name, payload }); },
    }),
    lookAt: () => new Promise((r) => { resolveLook = r; }),
    digTime: () => 500,
    swingArm: () => {},
  });
  const body = Object.assign(new EventEmitter(), { epoch: 1, dimension: () => 'overworld' });
  installDig763(mockBot, { body });

  const ac = new AbortController();
  const block = { name: 'stone', stateId: 10, position: { x: 1, y: 64, z: 0 } };
  const digPromise = mockBot.dig(block, true, 'auto', { signal: ac.signal });

  await new Promise((r) => setTimeout(r, 10));
  const t0 = Date.now();
  ac.abort(new ContractError(E.INTERRUPTED, 'Cancelled during look'));

  let digErr = null;
  try {
    await Promise.race([
      digPromise,
      new Promise((_, rej) => setTimeout(() => rej(new Error('dig-763 prepare abort timed out')), 300)),
    ]);
  } catch (err) {
    digErr = err;
  }
  const elapsed = Date.now() - t0;
  assert.ok(digErr, 'dig-763 must reject promptly when aborted during async prepare');
  assert.notEqual(digErr.message, 'dig-763 prepare abort timed out', 'dig-763 must not wait for stalled bot.look on abort');
  assert.equal(digErr.details?.dispatch, 'notSent');
  assert.ok(elapsed < 200);
  // Resolving look later must NOT send block_dig
  resolveLook?.();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(packets.length, 0, 'must not send block_dig after cancelled prepare');

  // Part B: digAt collect:false removes abort listener after setImmediate settles
  let addedAbortListeners = 0;
  let removedAbortListeners = 0;
  const fakeSignal = {
    aborted: false,
    addEventListener(ev, fn, opts) { if (ev === 'abort') addedAbortListeners++; },
    removeEventListener(ev, fn) { if (ev === 'abort') removedAbortListeners++; },
  };
  const digHost = {
    ...digAndPlaceDriverMethods,
    epoch: 1,
    data: { blockLoot: { stone: { drops: [{ item: 'cobblestone' }] } } },
    rawBlock: () => ({ name: 'stone', stateId: 10, diggable: true }),
    terrain: () => ({
      at: () => ({ name: 'stone', stateId: 10, loaded: true, fenced: false, isHazard: false, isWater: false }),
      isWriteFenced: () => false,
      surfaceAt: () => 64,
    }),
    miningChoice: () => ({ ok: true }),
    approachBlock: async () => ({ ok: true, witness: {} }),
    ownAirSupply: () => 300,
    ownOxygenLevel: () => 1,
    authoritativeCount: () => 0,
    cutBlock: async (_target, _pos, _op, _auth, _verifier, opts) => {
      const followup = opts.afterBreak?.();
      if (followup) await followup();
    },
    operation: async (_ctx, fn) => fn({
      bot: {
        entity: { position: { x: 0.5, y: 64, z: 0.5 } },
        heldItem: { name: 'iron_pickaxe' },
        entities: {},
        registry: { blocksByName: { stone: { diggable: true } } },
      },
      signal: fakeSignal,
      guard: () => {},
    }),
  };
  const digRes = await digHost.digAt({ x: 1, y: 64, z: 0 }, { collect: false }, () => {}, {});
  assert.equal(digRes.status, 'ok');
  assert.equal(addedAbortListeners, removedAbortListeners, 'digAt collect:false must remove its abort listener after setImmediate resolves');

  // Part C: PlacementVerifier.place handles plain object and string softYieldSignal.reason
  for (const reason of [{ reason: 'yielded_to_owner', source: 'owner_chat' }, 'yielded_to_owner']) {
    const pvBody = Object.assign(new EventEmitter(), {
      epoch: 1,
      dimension: () => 'overworld',
      authoritativeInventorySeq: () => 0,
      authoritativeCount: () => 5,
    });
    const pv = new PlacementVerifier(pvBody, { timeoutMs: 300 });
    const softAc = new AbortController();
    softAc.abort(reason);
    let placeErr = null;
    try {
      await pv.place(
        { epoch: 1, pos: { x: 1, y: 64, z: 1 }, expectedState: 'cobblestone', softYieldSignal: softAc.signal },
        () => true
      );
    } catch (err) {
      placeErr = err;
    }
    assert.ok(placeErr instanceof ContractError, `place must reject with ContractError for reason=${JSON.stringify(reason)}, got ${placeErr}`);
    assert.equal(placeErr.code, E.INTERRUPTED);
    assert.equal(placeErr.details?.dispatch, 'notSent');
    assert.equal(placeErr.details?.reason, 'yielded_to_owner');
  }
});

// ---------------------------------------------------------------------------
// SF4: window type vs block name container invalidation & no { ...op } MutationTracker flattening
// ---------------------------------------------------------------------------
test('SF4 | shouldInvalidateContainerMemory distinguishes window types from block names and window-transport preserves MutationTracker', async () => {
  // Window type names (with or without minecraft: prefix) must NOT falsely wipe matching block containers
  assert.equal(
    shouldInvalidateContainerMemory({ prevName: 'barrel', prevProps: { open: false }, nextName: 'barrel', nextProps: { open: true }, knownType: 'generic_9x3' }),
    false
  );
  assert.equal(
    shouldInvalidateContainerMemory({ prevName: null, prevProps: null, nextName: 'barrel', nextProps: { open: true }, knownType: 'generic_9x3' }),
    false
  );
  assert.equal(
    shouldInvalidateContainerMemory({ prevName: null, prevProps: null, nextName: 'barrel', nextProps: { open: true }, knownType: 'minecraft:generic_9x3' }),
    false
  );
  assert.equal(
    shouldInvalidateContainerMemory({ prevName: null, prevProps: null, nextName: 'chest', nextProps: { type: 'left' }, knownType: 'generic_9x6', partnerPos: { x: 1, y: 64, z: 0 } }),
    false
  );
  assert.equal(
    shouldInvalidateContainerMemory({ prevName: null, prevProps: null, nextName: 'red_shulker_box', nextProps: {}, knownType: 'shulker_box' }),
    false
  );
  // Broken container (nextName === 'air') MUST still invalidate even when knownType is a window type
  assert.equal(
    shouldInvalidateContainerMemory({ prevName: null, prevProps: null, nextName: 'air', nextProps: {}, knownType: 'generic_9x3' }),
    true
  );
  assert.equal(
    shouldInvalidateContainerMemory({ prevName: null, prevProps: null, nextName: 'air', nextProps: {}, knownType: 'minecraft:furnace' }),
    true
  );

  // _recordOpenedContainerSnapshot prefers live block name over generic win.type when opened.block is missing
  let recordedSnap = null;
  const transportHost = {
    ...windowTransportMethods,
    epoch: 1,
    ledger: { windowGeneration: 1, current: null },
    rawBlock: (pos) => (pos?.x === 2 ? { name: 'barrel' } : null),
    containerMemory: {
      recordSnapshot: (snap) => {
        recordedSnap = snap;
        return { ...snap, canonicalPos: snap.pos };
      },
    },
    emit: () => {},
  };
  const win = { id: 3, type: 'minecraft:generic_9x3', title: 'Barrel' };
  const active = { id: 3, window: win, generation: 1, containerSlots: [] };
  transportHost.ledger.current = active;
  transportHost._recordOpenedContainerSnapshot(
    { bot: { currentWindow: win, game: { dimension: 'overworld' } } },
    { epoch: 1, dimension: 'overworld', pos: { x: 2, y: 64, z: 2 }, windowId: 3, generation: 1 },
    win,
    active
  );
  assert.equal(recordedSnap?.containerType, 'barrel', 'should prefer live block name over generic win.type');

  // Verify no { ...op } spread flattens MutationTracker in window-transport.ts syncEvidence call
  let syncedOp = null;
  const parentOp = deriveOperationContext({
    bot: { _syncWindow: async () => {}, currentWindow: null, inventory: { id: 0, slots: Array(46).fill(null) } },
    epoch: 1,
    signal: new AbortController().signal,
    guard: () => {},
    wait: (p) => p,
    mutationRecord: createMutationRecord(),
  });
  const srcStack = { name: 'stone', count: 4 };
  const moveWin = { id: 0, slots: Array(46).fill(null), selectedItem: null };
  moveWin.slots[9] = srcStack;
  const moveSlots = new Map([[9, srcStack]]);
  const moveScope = {
    op: parentOp,
    player: true,
    window: moveWin,
    s: { bot: parentOp.bot, slotReceipt: 1 },
    valid: () => true,
    initialized: () => true,
    cursor: () => null,
    slot: (idx) => moveSlots.get(idx) ?? null,
  };
  let waitCalls = 0;
  const moveHost = {
    ...windowTransportMethods,
    epoch: 1,
    data: { itemsByName: { stone: { stackSize: 64 } } },
    session: moveScope.s,
    ledger: { windowGeneration: 1, inventoryStateStale: false },
    withPinnedWindowClick: async (_scope, fn) => fn({ blocked: false, sent: true }),
    inventoryWaitMs: () => 50,
    syncEvidence: async (_win, childOp) => {
      syncedOp = childOp;
      childOp._dispatched = true;
    },
    waitForCondition: async () => {
      waitCalls++;
      if (waitCalls >= 2) {
        moveSlots.set(10, srcStack);
        moveSlots.delete(9);
      }
      return true;
    },
    track: (p) => p,
    on: () => {},
    off: () => {},
  };
  parentOp.bot.clickWindow = () => Promise.resolve();
  await moveHost.moveInventoryStack(moveScope, 9, 10, 4, srcStack, null);
  assert.ok(syncedOp, 'syncEvidence must be called with derived childOp');
  assert.equal(parentOp._dispatched, true, 'childOp mutation/dispatch must propagate to parentOp via deriveOperationContext');
});
