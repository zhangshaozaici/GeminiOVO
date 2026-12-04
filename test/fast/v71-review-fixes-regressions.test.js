import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX, validateCapabilityArgs } from '../../dist/contracts/index.js';
import { abortable } from '../../dist/body/world/driver-helpers.js';
import { installDig763 } from '../../dist/body/protocol/dig-763.js';
import { PlacementVerifier } from '../../dist/body/placement-verifier.js';
import { digAndPlaceDriverMethods } from '../../dist/body/v5/dig-and-place-driver.js';
import { executeWindow } from '../../dist/body/v5/window-executor.js';
import { windowTransportMethods } from '../../dist/body/inventory/window-transport.js';
import { deriveOperationContext, createMutationRecord } from '../../dist/body/action-txn.js';
import { planDiscardCorridor } from '../../dist/body/inventory/capacity.js';
import { Goals, JourneyOrchestrator, TerrainView } from '../../dist/body/navigation/index.js';
import { navigationGoal } from '../../dist/body/navigation/goals.js';
import { EventLog, isAttentionEvent } from '../../dist/daemon/event-log.js';
import { MemoryStore } from '../../dist/daemon/memory-store.js';
import { DaemonCore } from '../../dist/daemon/daemon-core.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { ScriptRunner } from '../../dist/runner/script-runner.js';
import { PLAYBOOK_MODULES, createHelpers } from '../../dist/runner/playbooks/index.js';

function makeGridTerrain(blockFn) {
  const mk = (name) => {
    const isAir = name === 'air';
    return {
      loaded: true,
      fenced: false,
      solid: !isAir,
      name,
      stateId: isAir ? 0 : 1,
      properties: {},
      shapes: isAir ? [] : [[0, 0, 0, 1, 1, 1]],
      minY: 0,
      maxY: isAir ? 0 : 1,
      isFullBlock: !isAir,
      isSolidFloor: !isAir,
      isAir,
      isReplaceable: isAir,
      isWater: false,
      isWaterVolume: false,
      isWaterlogged: false,
      isLava: false,
      isHazard: false,
      isPointedDripstone: false,
      isIce: false,
      isFalling: false,
      diggable: !isAir,
      hardness: isAir ? 0 : 1.5,
      harvestTools: undefined,
      isClimbable: false,
      isWoodenDoorLike: false,
      isFoliageObstacle: false,
      isSoftCover: false,
    };
  };
  const tv = new TerrainView(null, { version: '1.20.1' });
  tv.at = (p) => mk(blockFn(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)));
  return tv;
}

test('Review MF-1 | cutBlock with real abortable op.wait + real installDig763 preserves aborted_clean and releases fence', async () => {
  const pos = { x: 4, y: 64, z: 4 };
  const packets = [];
  const client = new EventEmitter();
  client.write = (name, data) => { packets.push({ name, data }); };
  const block = {
    name: 'stone',
    type: 1,
    stateId: 1,
    position: { x: pos.x, y: pos.y, z: pos.z },
    diggable: true,
    hardness: 1.5,
    canHarvest: () => true,
    digTime: () => 500,
  };
  const digTerrain = makeGridTerrain((x, y, z) => {
    if (y === 63) return 'stone';
    if (x === pos.x && y === pos.y && z === pos.z) return 'stone';
    return 'air';
  });
  const bot = Object.assign(new EventEmitter(), {
    _client: client,
    game: { dimension: 'overworld', gameMode: 'survival' },
    entity: { position: { x: 2.5, y: 64, z: 4.5 }, yaw: 0, pitch: 0, onGround: true, isInWater: false, effects: {} },
    heldItem: { name: 'iron_pickaxe', type: 100, count: 1, enchants: [] },
    quickBarSlot: 0,
    inventory: { slots: [] },
    registry: { blocksByName: { stone: { id: 1, name: 'stone', hardness: 1.5, diggable: true, harvestTools: { 100: true } } }, itemsByName: {} },
    blockAt: () => block,
    digTime: () => 500,
    lookAt: async () => {},
    swingArm: () => {},
    stopDigging: () => {},
  });
  installDig763(bot, { getEpoch: () => 1, getDimension: () => 'overworld', confirmTimeoutMs: 400 });

  const tracked = new Set();
  const host = {
    ...digAndPlaceDriverMethods,
    epoch: 1,
    profile: { name: 'survival' },
    session: { bot, activeDigKeys: new Map(), foregroundAnchors: [] },
    data: { blockLoot: { stone: { drops: [{ item: 'cobblestone' }] } } },
    ledger: { item: (slot) => (slot === 36 ? bot.heldItem : null) },
    terrain: () => digTerrain,
    ownAirSupply: () => 300,
    ownOxygenLevel: () => 20,
    track: (p) => { const task = Promise.resolve(p); tracked.add(task); task.then(() => tracked.delete(task), () => tracked.delete(task)); return task; },
    rawBlock: () => block,
    workWitness: () => ({ ok: true, witness: { hit: { pos, normal: { x: -1, y: 0, z: 0 }, point: { x: 4, y: 64.5, z: 4.5 } } } }),
    miningChoice: () => ({ ok: true, timeMs: 500, item: bot.heldItem, swap: false }),
    equip: async () => {},
    aimOnWire: async () => {},
    authoritativeItems: () => [{ slot: 36, name: 'iron_pickaxe', type: 100, count: 1 }],
    coupledDigCells: () => [pos],
    recordForegroundAnchor: () => {},
    dimension: () => 'overworld',
  };

  const ac = new AbortController();
  const op = deriveOperationContext({
    bot,
    epoch: 1,
    signal: ac.signal,
    guard: () => { if (ac.signal.aborted) throw ac.signal.reason; },
    wait: (p) => abortable(host.track(p), ac.signal),
    mutationRecord: createMutationRecord(),
  });

  const verifier = new PlacementVerifier(
    Object.assign(new EventEmitter(), { epoch: 1, dimension: () => 'overworld', authoritativeInventorySeq: () => 0, authoritativeCount: () => 0 }),
    { timeoutMs: 400, digConfirmTimeoutMs: 400 }
  );

  // Abort right after startDigging (status 0) is sent on wire, before status 2 completes.
  const origWrite = client.write;
  client.write = (name, data) => {
    origWrite(name, data);
    if (name === 'block_dig' && data.status === 0) {
      queueMicrotask(() => ac.abort(new ContractError(E.INTERRUPTED, 'reflex_preempt')));
    }
  };

  let err = null;
  try {
    await host.cutBlock(block, pos, op, () => {}, verifier, {});
  } catch (e) {
    err = e;
  }

  assert.ok(err, 'Expected aborted cutBlock to throw');
  assert.equal(err.details?.effects, FX.CONFIRMED, 'Real abortable op.wait must not eat dig-763 aborted_clean');
  assert.equal(err.details?.reason, 'aborted_clean');
  assert.equal(verifier.isWriteLocked('4,64,4'), false, 'Clean pre-commit dig abort must not lock write fence');
  assert.equal(op.mutationRecord.hasPendingMutation(), false, 'Mutation record must not stay pending after clean abort');
  assert.ok(packets.some((p) => p.name === 'block_dig' && p.data.status === 1), 'dig-763 must emit status 1 abort packet');
});

test('Review MF-2 | memory schema accepts containerKey, executeWindow emits containerDelta, and DaemonCore auto-fulfills container commitment', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-ovo-mf2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const body = new FakeBodyAdapter();
  await body.connect();
  const core = new DaemonCore({
    body,
    runner: new ScriptRunner({ overrideDir: null }),
    memoryStore: new MemoryStore({ dir }),
  });
  t.after(() => core.close());
  core.state = 'ready';
  core.epoch = 1;
  body.setEpoch(1);

  // 1. MCP memory tool schema accepts containerKey with additionalProperties: false.
  const added = await core.call('memory', {
    action: 'commitments',
    op: 'add',
    player: 'Alice',
    role: 'owner',
    item: 'iron_ingot',
    count: 4,
    pos: { x: 10, y: 64, z: 10 },
    dimension: 'overworld',
    containerKey: 'overworld|10,64,10',
  });
  assert.ok(added?.id, 'memory commitments add with containerKey must succeed');

  // 2. Also add a nether commitment with same coords (no dimension field) to verify no cross-dimension fallback.
  const netherAdded = await core.call('memory', {
    action: 'commitments',
    op: 'add',
    player: 'Bob',
    role: 'owner',
    item: 'iron_ingot',
    count: 4,
    pos: { x: 10, y: 64, z: 10 },
    containerKey: 'the_nether|10,64,10',
  });
  assert.ok(netherAdded?.id);

  // 3. Real executeWindow('move') with real windowTransportMethods.inventoryWindow into an open container produces containerKey/containerPos/containerDelta.
  const containerWin = {
    id: 3,
    type: 'minecraft:generic_9x3',
    inventoryStart: 27,
    slots: new Array(63).fill(null),
    selectedItem: null,
  };
  const containerSlots = new Array(27).fill(null);
  // Storage slot 9 maps to window slot 27 (inventoryStart = 27).
  const playerSlots = new Map([[9, { name: 'iron_ingot', count: 6, type: 265, itemId: 265 }]]);
  const fakeDriver = {
    epoch: 1,
    data: { itemsByName: { iron_ingot: { stackSize: 64 } } },
    ledger: {
      seq: 1,
      windowGeneration: 7,
      inventoryStateStale: false,
      current: { id: 3, window: containerWin, containerSlots, cursor: null },
      item: (i) => playerSlots.get(i) ?? null,
    },
    session: {
      bot: { currentWindow: containerWin, inventory: { id: 0 }, game: { dimension: 'overworld' }, clickWindow: async () => {} },
      ended: false,
      slotReceipt: 1,
      lastOpenedContainer: {
        epoch: 1,
        dimension: 'overworld',
        pos: { x: 10, y: 64, z: 10 },
        windowId: 3,
        generation: 7,
      },
    },
    inventoryWindow: windowTransportMethods.inventoryWindow,
    inventoryEvidence: async (_scope, pred) => Boolean(pred()),
    operation: async (_ctx, fn) => fn(deriveOperationContext({
      bot: fakeDriver.session.bot,
      epoch: 1,
      signal: new AbortController().signal,
      guard: () => {},
      wait: (p) => p,
      mutationRecord: createMutationRecord(),
    })),
    inventoryReady: async () => true,
    moveInventoryStack: async (_scope, from, to, moveCount, source) => {
      const fromIsContainer = from < containerWin.inventoryStart;
      const toIsContainer = to < containerWin.inventoryStart;
      const rem = source.count - moveCount;
      if (fromIsContainer) {
        containerSlots[from] = rem > 0 ? { ...source, count: rem } : null;
      } else {
        const fromPlayerSlot = 9 + (from - containerWin.inventoryStart);
        if (rem > 0) playerSlots.set(fromPlayerSlot, { ...source, count: rem });
        else playerSlots.delete(fromPlayerSlot);
      }
      if (toIsContainer) {
        const prev = containerSlots[to];
        containerSlots[to] = prev ? { ...prev, count: prev.count + moveCount } : { ...source, count: moveCount };
      } else {
        const toPlayerSlot = 9 + (to - containerWin.inventoryStart);
        const prev = playerSlots.get(toPlayerSlot);
        playerSlots.set(toPlayerSlot, prev ? { ...prev, count: prev.count + moveCount } : { ...source, count: moveCount });
      }
      fakeDriver.session.slotReceipt++;
    },
  };

  // 2b. Moving items strictly INSIDE the container (slot 0 -> slot 1) has net delta 0 and must NOT emit containerDelta or fulfill commitment.
  containerSlots[0] = { name: 'iron_ingot', count: 4, type: 265, itemId: 265 };
  const rearrangeReceipt = await executeWindow(fakeDriver, { action: 'move', from: 0, to: 1, count: 4, windowId: 3, generation: 7 }, {});
  assert.equal(rearrangeReceipt.status, 'ok');
  assert.equal(rearrangeReceipt.effects, FX.CONFIRMED);
  assert.equal(rearrangeReceipt.containerDelta, undefined, 'Intra-container move must not emit positive containerDelta');
  containerSlots[1] = null;

  const winReceipt = await executeWindow(fakeDriver, { action: 'move', from: 27, to: 0, count: 4, windowId: 3, generation: 7 }, {});
  assert.equal(winReceipt.status, 'ok');
  assert.equal(winReceipt.effects, FX.CONFIRMED);
  assert.equal(winReceipt.containerKey, 'overworld|10,64,10');
  assert.deepEqual(winReceipt.containerPos, { x: 10, y: 64, z: 10 });
  assert.deepEqual(winReceipt.containerDelta, { iron_ingot: 4 });

  // 4. Pipe that real executeWindow receipt through DaemonCore run_script -> mc.window dispatch.
  const origExec = body.execute.bind(body);
  body.execute = async (cap, args, ctx) => {
    if (cap === 'mc.window') return winReceipt;
    return origExec(cap, args, ctx);
  };
  const runRes = await core.call('run_script', {
    request_id: 'mf2-container-commit-1',
    code: 'return await mc.window({ action: "move", from: 27, to: 0, count: 4, windowId: 3, generation: 7 });',
  });
  assert.equal(runRes.state, 'ok');

  const listed = await core.call('memory', { action: 'commitments', op: 'list' });
  const alice = listed.commitments.find((c) => c.id === added.id);
  const bob = listed.commitments.find((c) => c.id === netherAdded.id);
  assert.equal(alice?.status, 'fulfilled', 'Overworld chest commitment must auto-fulfill from confirmed mc.window');
  assert.equal(alice?.evidence?.via, 'container_write');
  assert.equal(bob?.status, 'open', 'Nether containerKey commitment must NOT cross-dimensionally match overworld receipt');
});

test('Review MF-3 | EventLog.clearQueryLocalAcked is idempotent after bumpEpoch + brain read, preventing duplicate query delivery', () => {
  const events = new EventLog({ capacity: 50 });
  const ev = events.append('query', {
    username: 'Owner',
    text: 'where are we?',
    role: 'owner',
    local_acked: true,
    local_answer_pending: true,
  });
  const seq = ev.seq;
  // Simulate bumpEpoch clearing pending local answers before brain reads.
  assert.equal(events.clearPendingLocalAnswers(), 1);
  // Brain reads attention events (advances _maxAttentionCursor past seq).
  const firstRead = events.read(0, 50, { attentionFilter: isAttentionEvent });
  assert.equal(firstRead.events.length, 1);
  assert.equal(firstRead.events[0].seq, seq);

  // Stale epoch async chat promise later settles and calls clearQueryLocalAcked(seq) again.
  assert.equal(events.clearQueryLocalAcked(seq), false);
  const secondRead = events.read(firstRead.next_cursor, 50, { attentionFilter: isAttentionEvent });
  assert.equal(secondRead.events.length, 0, 'Already-read query must NOT be re-emitted with a new seq');
});

test('Review MF-4 | preScreenWorkStances covers ceiling/trunk dy=-5..+3 and invalidatePreScreen admits newly excavated stances', () => {
  let excavated = false;
  const terrain = makeGridTerrain((x, y, z) => {
    // Solid floor at y=63 (feet at y=64).
    if (y === 63) return 'stone';
    // Ceiling ore targets at y=69 (dy = -5 from floor y=64 -> eye 65.62, dist to [69,70] = 3.38 <= 4.25).
    if (y === 69 && z === 0 && (x === 0 || x === 1)) return 'iron_ore';
    // Nearby platform at x=3, y=66 (feet y=67, dy=-2) so preScreened is non-empty initially.
    if (x === 3 && z === 0 && y === 66) return 'stone';
    // Stance at x=-2, y=64 initially filled with stone, later excavated to air.
    if (!excavated && x === -2 && z === 0 && (y === 64 || y === 65)) return 'stone';
    return 'air';
  });

  const goal = navigationGoal(Goals.work({
    op: 'dig',
    targets: [{ x: 0, y: 69, z: 0 }, { x: 1, y: 69, z: 0 }],
    reach: 4.5,
  }), terrain);

  // Standing directly beneath ceiling ore at y=64 (dy=-5) must NOT be pruned by preScreened.
  const floorHits = [...goal.matchSteps({ x: 0, y: 64, z: 0 }, terrain.cached())].filter(Boolean);
  assert.ok(floorHits.length > 0, 'Ceiling ore stance at dy=-5 must be preserved in preScreenWorkStances');

  // Excavate a brand new stance at (-2, 64, 0) in a subsequent navigation round.
  excavated = true;
  const staleHits = [...goal.matchSteps({ x: -2, y: 64, z: 0 }, terrain.cached())].filter(Boolean);
  assert.equal(staleHits.length, 0, 'Before invalidatePreScreen(), newly excavated stance is pruned by stale preScreened');
  goal.invalidatePreScreen();
  const newHits = [...goal.matchSteps({ x: -2, y: 64, z: 0 }, terrain.cached())].filter(Boolean);
  assert.ok(newHits.length > 0, 'Newly excavated stance must match on fresh terrain.cached() after invalidatePreScreen()');
  const snapGoal = goal.snapshot();
  const snapHits = [...snapGoal.matchSteps({ x: -2, y: 64, z: 0 }, terrain.cached())].filter(Boolean);
  assert.ok(snapHits.length > 0, 'goal.snapshot() after invalidatePreScreen() must not resurrect stale preScreened pruning');
});

test('Review MF-5 | validateCapabilityArgs(mc.move) preserves omitted timeoutMs so JourneyOrchestrator dynamic estimate applies', async () => {
  const withoutTimeout = validateCapabilityArgs('mc.move', { to: { x: 180, y: 64, z: 0 } });
  assert.equal('timeoutMs' in withoutTimeout, false, 'Omitting timeoutMs must NOT inject default 30000 in validated args');
  const withTimeout = validateCapabilityArgs('mc.move', { to: { x: 180, y: 64, z: 0 }, timeoutMs: 45_000 });
  assert.equal(withTimeout.timeoutMs, 45_000);

  let pos = { x: 0, y: 64, z: 0 };
  let totalLegBudgetObserved = 0;
  const orch = new JourneyOrchestrator({
    getPos: () => ({ ...pos }),
    getEpoch: () => 1,
    runLeg: async (_legArgs, legCtx) => {
      totalLegBudgetObserved += legCtx.timeoutMs;
      pos = { x: 180, y: 64, z: 0 };
      return { status: 'ok', reached: true, pos: { ...pos }, distance: 0, edits: { broken: 0, placed: 0, opened: 0 }, effects: FX.CONFIRMED };
    },
  });
  const res = await orch.execute(withoutTimeout, { epoch: 1 });
  assert.equal(res.reached, true);
  // 180 blocks overland estimates > 30s (capped at 120s), proving dynamic timeout was not truncated to 30s.
  assert.ok(totalLegBudgetObserved > 30_000, `Expected dynamic timeout > 30000ms, got ${totalLegBudgetObserved}ms`);
});

test('Review MF-6 | planDiscardCorridor aims into carved pocket on stepAway=false, and transfer.js preserves last seal block, surfaces seal failure, and caps tunnel budget', async () => {
  // 1. Tunnel along Z (clear >= 3 blocks north/south) + 2-block side pocket at +X (eye level y=65 only, feet y=64 solid).
  const tunnelTerrain = makeGridTerrain((x, y, z) => {
    if (y <= 63 || y >= 66) return 'stone';
    // 1-wide Z corridor at x=0 (y=64 and y=65 open for z in [-4, 4]).
    if (x === 0 && z >= -4 && z <= 4) return 'air';
    // Carved side pocket at +X (x=1, x=2), eye level y=65 only (feet y=64 remains stone).
    if ((x === 1 || x === 2) && y === 65 && z === 0) return 'air';
    return 'stone';
  });
  const corridor = planDiscardCorridor(tunnelTerrain, { x: 0.5, y: 64, z: 0.5 }, {
    avoidHeading: { x: -1, z: 0 },
    requireStepAway: false,
  });
  assert.ok(corridor, 'Expected valid corridor');
  assert.deepEqual(corridor.throwDir, { dx: 1, dz: 0 }, 'stepAway=false with avoidHeading must aim directly into carved +X pocket');

  const pb = PLAYBOOK_MODULES.transfer;
  const makeTunnelBlocks = (fp) => ({
    blocks: (() => {
      const list = [];
      for (let dx = -3; dx <= 3; dx++) {
        for (let dy = -1; dy <= 3; dy++) {
          for (let dz = -3; dz <= 3; dz++) {
            list.push({ pos: { x: fp.x + dx, y: fp.y + dy, z: fp.z + dz }, state: 'known', block: 'stone' });
          }
        }
      }
      return list;
    })(),
  });

  // 2. Single stack of <= 64 cobblestone (only discardable item) must drop count-1 and preserve 1 to seal.
  const dropCalls = [];
  let cobbleCount = 16;
  const mc1 = {
    observe: async ({ what }) => {
      if (what === 'blocks') return makeTunnelBlocks({ x: 0, y: 64, z: 0 });
      return {
        pos: { x: 0.5, y: 64, z: 0.5 },
        inventory: { cobblestone: cobbleCount },
        emptySlots: cobbleCount > 1 ? 0 : 1,
      };
    },
    dig: async () => ({ status: 'ok', effects: 'confirmed', broken: true }),
    equip: async () => ({ status: 'ok', effects: 'confirmed' }),
    use: async () => { cobbleCount -= 1; return { status: 'ok', effects: 'confirmed' }; },
    drop: async (opts) => {
      dropCalls.push(opts);
      if (opts.auto && opts.stepAway) return { status: 'blocked', effects: 'confirmed', dispatch: 'notSent', reason: 'no_step_away_exit' };
      cobbleCount -= opts.count;
      return { status: 'ok', effects: 'confirmed', item: opts.item, count: opts.count };
    },
  };
  const gatherRecoveryCtx = {
    mission: {
      isRecovery: true,
      playbook: 'gather',
      params: { route: 'wilderness', maxBreakBudget: 2, maxPlaceBudget: 1 },
    },
  };
  const r1 = await pb.run(
    { mode: 'make_room', minEmptySlots: 1 },
    { mc: mc1, helpers: createHelpers(), runtimeCtx: gatherRecoveryCtx }
  );
  const pocketDrop = dropCalls.find((c) => c.stepAway === false);
  assert.ok(pocketDrop, 'Expected tunnel-seal drop call');
  assert.equal(pocketDrop.item, 'cobblestone');
  assert.equal(pocketDrop.count, 15, 'Must leave 1 seal block when sealItem is the sole discardable stack');
  assert.equal(r1.effects, 'confirmed');

  // 3. Seal failure must surface partial/seal_failed rather than silent ok, and multi-slot budget must cap digs <= 2.
  let digCalls = 0;
  const mc2 = {
    observe: async ({ what }) => {
      if (what === 'blocks') return makeTunnelBlocks({ x: 0, y: 64, z: 0 });
      return {
        pos: { x: 0.5, y: 64, z: 0.5 },
        inventory: { cobblestone: 64, dirt: 64, gravel: 64 },
        emptySlots: 0,
      };
    },
    dig: async () => { digCalls++; return { status: 'ok', effects: 'confirmed', broken: true }; },
    equip: async () => ({ status: 'ok', effects: 'confirmed' }),
    use: async () => ({ status: 'blocked', effects: 'confirmed', dispatch: 'notSent', reason: 'occupied_by_entity' }),
    drop: async (opts) => {
      if (opts.auto && opts.stepAway) return { status: 'blocked', effects: 'confirmed', dispatch: 'notSent', reason: 'no_step_away_exit' };
      return { status: 'ok', effects: 'confirmed', item: 'dirt', count: 64 };
    },
  };
  const r2 = await pb.run(
    { mode: 'make_room', minEmptySlots: 2 },
    { mc: mc2, helpers: createHelpers(), runtimeCtx: gatherRecoveryCtx }
  );
  assert.equal(r2.effects, 'partial', 'Seal failure must mark effects as partial');
  assert.match(String(r2.reason ?? ''), /^seal_failed:/, 'Seal failure reason must propagate');
  assert.equal(digCalls, 2, 'Multi-slot loop must never exceed maxBreakBudget=2');

  // 4. Even when the first tunnel-seal succeeds, subsequent make_room iterations must respect remaining maxBreakBudget=2.
  let digCalls3 = 0;
  let freeSlots3 = 0;
  const mc3 = {
    observe: async ({ what }) => {
      if (what === 'blocks') return makeTunnelBlocks({ x: 0, y: 64, z: 0 });
      return {
        pos: { x: 0.5, y: 64, z: 0.5 },
        inventory: { cobblestone: 64, dirt: 64, gravel: 64 },
        emptySlots: freeSlots3,
      };
    },
    dig: async () => { digCalls3++; return { status: 'ok', effects: 'confirmed', broken: true }; },
    equip: async () => ({ status: 'ok', effects: 'confirmed' }),
    use: async () => ({ status: 'ok', effects: 'confirmed' }),
    drop: async (opts) => {
      if (opts.auto && opts.stepAway) return { status: 'blocked', effects: 'confirmed', dispatch: 'notSent', reason: 'no_step_away_exit' };
      freeSlots3 += 1;
      return { status: 'ok', effects: 'confirmed', item: 'dirt', count: 64 };
    },
  };
  const r3 = await pb.run(
    { mode: 'make_room', minEmptySlots: 2 },
    { mc: mc3, helpers: createHelpers(), runtimeCtx: gatherRecoveryCtx }
  );
  assert.equal(digCalls3, 2, 'Second make_room slot must NOT dig again once tunnelBreakRemaining is exhausted');
  assert.equal(r3.confirmed, 1);
  assert.equal(r3.remaining, 1);

  // 5. Even when minEmptySlots=1 is met (remaining===0), a seal failure must still return status='escalate', effects='partial', and keep reason='seal_failed:...'.
  let freeSlots4 = 0;
  const mc4 = {
    observe: async ({ what }) => {
      if (what === 'blocks') return makeTunnelBlocks({ x: 0, y: 64, z: 0 });
      return {
        pos: { x: 0.5, y: 64, z: 0.5 },
        inventory: { cobblestone: 64, dirt: 64 },
        emptySlots: freeSlots4,
      };
    },
    dig: async () => ({ status: 'ok', effects: 'confirmed', broken: true }),
    equip: async () => ({ status: 'ok', effects: 'confirmed' }),
    use: async () => ({ status: 'blocked', effects: 'confirmed', dispatch: 'notSent', reason: 'occupied_by_entity' }),
    drop: async (opts) => {
      if (opts.auto && opts.stepAway) return { status: 'blocked', effects: 'confirmed', dispatch: 'notSent', reason: 'no_step_away_exit' };
      freeSlots4 = 1;
      return { status: 'ok', effects: 'confirmed', item: 'dirt', count: 64 };
    },
  };
  const r4 = await pb.run(
    { mode: 'make_room', minEmptySlots: 1 },
    { mc: mc4, helpers: createHelpers(), runtimeCtx: gatherRecoveryCtx }
  );
  assert.equal(r4.remaining, 0);
  assert.equal(r4.status, 'escalate', 'Unsealed tunnel must escalate even if target emptySlots was met');
  assert.equal(r4.effects, 'partial');
  assert.equal(r4.reason, 'seal_failed:occupied_by_entity');

  // 6. keepItems-protected sealItem (no other discardable) must never be dropped or trigger tunnel digging.
  let digCalls5 = 0;
  const dropCalls5 = [];
  const mc5 = {
    observe: async ({ what }) => {
      if (what === 'blocks') return makeTunnelBlocks({ x: 0, y: 64, z: 0 });
      return { pos: { x: 0.5, y: 64, z: 0.5 }, inventory: { cobblestone: 16 }, emptySlots: 0 };
    },
    dig: async () => { digCalls5++; return { status: 'ok', effects: 'confirmed', broken: true }; },
    equip: async () => ({ status: 'ok', effects: 'confirmed' }),
    use: async () => ({ status: 'ok', effects: 'confirmed' }),
    drop: async (opts) => {
      dropCalls5.push(opts);
      return { status: 'blocked', effects: 'confirmed', dispatch: 'notSent', reason: 'no_step_away_exit' };
    },
  };
  const r5 = await pb.run(
    { mode: 'make_room', minEmptySlots: 1, keepItems: ['cobblestone'] },
    { mc: mc5, helpers: createHelpers(), runtimeCtx: gatherRecoveryCtx }
  );
  assert.equal(digCalls5, 0, 'Must not dig tunnel pocket when only discardable item is protected by keepItems');
  assert.equal(dropCalls5.some((c) => c.stepAway === false), false, 'Must not drop keepItems-protected sealItem');
  assert.equal(r5.status, 'escalate');

  // 7. When d1 succeeds, d2 fails, and reseal fails, tryTunnelSealDrop must surface partial + seal_failed instead of masking d1 break.
  let digIdx6 = 0;
  const mc6 = {
    observe: async ({ what }) => {
      if (what === 'blocks') return makeTunnelBlocks({ x: 0, y: 64, z: 0 });
      return { pos: { x: 0.5, y: 64, z: 0.5 }, inventory: { cobblestone: 64, dirt: 64 }, emptySlots: 0 };
    },
    dig: async () => {
      digIdx6++;
      if (digIdx6 === 1) return { status: 'ok', effects: 'confirmed', broken: true };
      return { status: 'blocked', effects: 'confirmed', dispatch: 'notSent', reason: 'unbreakable' };
    },
    equip: async () => ({ status: 'ok', effects: 'confirmed' }),
    use: async () => ({ status: 'blocked', effects: 'confirmed', dispatch: 'notSent', reason: 'occupied_by_entity' }),
    drop: async () => ({ status: 'blocked', effects: 'confirmed', dispatch: 'notSent', reason: 'no_step_away_exit' }),
  };
  const r6 = await pb.run(
    { mode: 'make_room', minEmptySlots: 1 },
    { mc: mc6, helpers: createHelpers(), runtimeCtx: gatherRecoveryCtx }
  );
  assert.equal(r6.status, 'escalate');
  assert.equal(r6.effects, 'partial');
  assert.equal(r6.reason, 'seal_failed:occupied_by_entity');
});

test('Review SF-D & SF-E | MemoryStore pre-load stalls merge additively & travel(swim) stops immediately on non-final oscillation_loop', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-ovo-sfde-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const s1 = new MemoryStore({ dir });
  await s1.loadWorld('w1');
  const rec1 = s1.recordStall({ worldKey: 'w1', targetKey: 'fp-mine', reason: 'no_path', now: 1000 });
  s1.recordStall({ worldKey: 'w1', targetKey: 'fp-mine', reason: 'no_path', now: 2000 });
  await s1.flush();

  // New store instance records a stall BEFORE loadWorld finishes -> mergeWorldStates must sum count (2 + 1 = 3).
  const s2 = new MemoryStore({ dir });
  s2.recordStall({ worldKey: 'w1', targetKey: 'fp-mine', reason: 'no_path', now: 3000 });
  await s2.loadWorld('w1');
  const worldData = s2.worldGet({ worldKey: 'w1' });
  assert.equal(worldData.stalls[rec1.fingerprint].count, 3, 'Pre-load stall merge must add counts instead of overwriting disk count');
  assert.equal(worldData.stalls[rec1.fingerprint].stalled, true, 'Crossing default threshold 3 on pre-load merge must mark stalled=true');
  assert.ok(s2.isStallDeferred({ worldKey: 'w1', targetKey: 'fp-mine', now: 3500 }), 'Crossing threshold 3 on pre-load merge must activate deferral');

  // If disk already had stalled=true + deferredUntil, a pre-load write (count=1, stalled=false) must NOT clear stalled=true.
  const s3a = new MemoryStore({ dir });
  await s3a.loadWorld('w2');
  const r3a = s3a.recordStall({ worldKey: 'w2', targetKey: 'fp-stalled', reason: 'no_path', threshold: 2, deferMs: 60_000, now: 10_000 });
  s3a.recordStall({ worldKey: 'w2', targetKey: 'fp-stalled', reason: 'no_path', threshold: 2, deferMs: 60_000, now: 11_000 });
  await s3a.flush();
  const s3b = new MemoryStore({ dir });
  s3b.recordStall({ worldKey: 'w2', targetKey: 'fp-stalled', reason: 'no_path', threshold: 2, deferMs: 60_000, now: 12_000 });
  await s3b.loadWorld('w2');
  const w2 = s3b.worldGet({ worldKey: 'w2' });
  assert.equal(w2.stalls[r3a.fingerprint].count, 3);
  assert.equal(w2.stalls[r3a.fingerprint].stalled, true, 'Pre-load stall merge must preserve disk stalled=true');
  assert.ok(s3b.isStallDeferred({ worldKey: 'w2', targetKey: 'fp-stalled', now: 12_500 }), 'Merged stalled entry must remain deferred');

  // travel(swim) non-final leg stops immediately on oscillation_loop instead of looping to maxLegs.
  const travelPb = PLAYBOOK_MODULES.travel;
  let moveCalls = 0;
  const mcSwim = {
    observe: async () => ({ pos: { x: 0, y: 62, z: 0 }, oxygen: 20, inventory: {} }),
    move: async () => {
      moveCalls++;
      return { status: 'blocked', reached: false, effects: 'confirmed', reason: 'oscillation_loop', diagnosis: { code: 'oscillation_loop' } };
    },
    wait: async () => ({ status: 'ok' }),
  };
  const swimRes = await travelPb.run(
    { mode: 'swim', to: { x: 60, y: 62, z: 0 }, route: 'safe' },
    { mc: mcSwim, helpers: createHelpers() }
  );
  assert.equal(swimRes.status, 'escalate');
  assert.equal(swimRes.reason, 'oscillation_loop');
  assert.equal(moveCalls, 1, 'swim non-final leg must exit immediately on oscillation_loop');

  // travel(swim) reflex pause: 2x stagnant reflex pauses must escalate paused_by_reflex; progress during/after wait resets stagnation.
  let reflexCalls = 0;
  const mcReflexStagnant = {
    observe: async () => ({ pos: { x: 0, y: 62, z: 0 }, oxygen: 20, inventory: {} }),
    move: async () => {
      reflexCalls++;
      return { status: 'blocked', reached: false, effects: 'confirmed', reason: 'paused_by_reflex' };
    },
    wait: async () => ({ status: 'ok' }),
  };
  const reflexStagnantRes = await travelPb.run(
    { mode: 'swim', to: { x: 60, y: 62, z: 0 }, route: 'safe' },
    { mc: mcReflexStagnant, helpers: createHelpers() }
  );
  assert.equal(reflexStagnantRes.status, 'escalate');
  assert.equal(reflexStagnantRes.reason, 'paused_by_reflex');
  assert.equal(reflexCalls, 2, 'swim must stop after 2 stagnant reflex pauses');

  let swimPos = { x: 0, y: 62, z: 0 };
  let reflexProgLeg = 0;
  const mcReflexProgress = {
    observe: async () => ({ pos: { ...swimPos }, oxygen: 20, inventory: {} }),
    move: async ({ to }) => {
      reflexProgLeg++;
      if (reflexProgLeg <= 2) {
        return { status: 'blocked', reached: false, effects: 'confirmed', reason: 'paused_by_reflex' };
      }
      swimPos = { ...to };
      return { status: 'ok', reached: true, effects: 'confirmed' };
    },
    wait: async () => {
      // Simulate reflex moving the player forward during wait on each reflex pause.
      swimPos = { x: swimPos.x + 8, y: 62, z: 0 };
      return { status: 'ok' };
    },
  };
  const reflexProgRes = await travelPb.run(
    { mode: 'swim', to: { x: 24, y: 62, z: 0 }, route: 'safe' },
    { mc: mcReflexProgress, helpers: createHelpers() }
  );
  assert.equal(reflexProgRes.status, 'ok', 'Progress observed after reflex wait must reset stagnantLegs and allow swim completion');
});
