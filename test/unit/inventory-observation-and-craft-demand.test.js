import test from 'node:test';
import assert from 'node:assert/strict';
import { computeCraftMaterialDemand, dependencyRecipes } from '../../dist/contracts/index.js';
import { observeFromSlotSnapshot, observeInventorySnapshot } from '../../dist/daemon/inventory-observation.js';
import { collectMainTaskReservations, evaluateInterleaveCandidate, readInterleaveSlotInfo } from '../../dist/daemon/interleave-eligibility.js';
import { DaemonCore, EventLog } from '../../dist/daemon/index.js';
import { BlockWritePolicy, OwnerRegistry } from '../../dist/policy/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

const WORLD = 'b1-b2-world';
const DIM = 'overworld';
const FURNACE = { x: 4, y: 64, z: -2 };
const CHEST = { x: 7, y: 64, z: -2 };

function makeOk(returned) {
  return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', effects: 'confirmed', ...returned } };
}

function makeSlots(entries) {
  const slots = new Array(46).fill(null);
  for (const [idx, val] of entries) slots[idx] = val;
  return slots;
}

test('B1: unified inventory observation handles known, partial unknown slots, stale, empty slots, duplicate stacks, and stale epoch consistently', () => {
  // 1. Partial unknown slot: 6 iron_ingot across two stacks + 1 unknown slot -> proves >= 6, NOT == 6 or < 7!
  const partialSnap = {
    epoch: 3,
    stale: false,
    emptySlots: 10,
    slots: makeSlots([
      [9, { name: 'minecraft:iron_ingot', count: 4 }],
      [10, { name: 'iron_ingot', count: 2 }],
      [11, { state: 'present_unknown' }],
    ]),
  };
  const partialObs = observeFromSlotSnapshot(partialSnap, 3);
  assert.equal(partialObs.ok, true);
  assert.equal(partialObs.hasUnknownSlots, true);
  assert.equal(partialObs.unknownSlotCount, 1);
  assert.equal(partialObs.minCount('iron_ingot'), 6);
  assert.equal(partialObs.exactCount('iron_ingot'), null, 'must never claim exact count when a slot is unknown');
  assert.equal(partialObs.compareCount('iron_ingot', '>=', 6), 'matched');
  assert.equal(partialObs.compareCount('iron_ingot', '==', 6), 'unknown');
  assert.equal(partialObs.compareCount('iron_ingot', '<', 7), 'unknown');
  assert.equal(partialObs.compareCount('iron_ingot', '<', 6), 'not_matched');
  assert.equal(partialObs.freeSlots, 10);

  // Interleave safety reader rejects partial unknown slots instead of treating unknown slot as empty/zero
  const fakeBody = { slotSnapshot: () => partialSnap };
  const ilRes = readInterleaveSlotInfo(fakeBody, 3);
  assert.equal(ilRes.ok, false);
  assert.equal(ilRes.reason, 'inventory_unknown_slot');

  // 2. Stale snapshot & stale epoch both fail closed
  const staleObs = observeFromSlotSnapshot({ ...partialSnap, stale: true }, 3);
  assert.equal(staleObs.ok, false);
  assert.equal(staleObs.reason, 'inventory_stale');

  const oldEpochObs = observeFromSlotSnapshot(partialSnap, 4);
  assert.equal(oldEpochObs.ok, false);
  assert.equal(oldEpochObs.reason, 'inventory_epoch_stale');

  // 3. Clean fresh snapshot yields exact counts & free slots
  const cleanSnap = {
    epoch: 3,
    stale: false,
    slots: makeSlots([
      [9, { name: 'iron_ingot', count: 4 }],
      [10, { name: 'iron_ingot', count: 2 }],
    ]),
  };
  const cleanObs = observeInventorySnapshot({ slotSnapshot: () => cleanSnap }, 3);
  assert.equal(cleanObs.ok, true);
  assert.equal(cleanObs.hasUnknownSlots, false);
  assert.equal(cleanObs.exactCount('iron_ingot'), 6);
  assert.equal(cleanObs.freeSlots, 34);
  assert.equal(cleanObs.compareCount('iron_ingot', '==', 6), 'matched');
});

test('B2: single-source craft demand covers 6->16, 6->3, 3->1, cross-batch, multi-recipe choice, and sequential consumption sum', () => {
  // 6->16 iron_bars & glass_pane, 6->3 iron_door, 3->1 bucket, cross-batch 17->12
  assert.deepEqual(computeCraftMaterialDemand('iron_bars', 16).ingredients, { iron_ingot: 6 });
  assert.deepEqual(computeCraftMaterialDemand('iron_bars', 17).ingredients, { iron_ingot: 12 });
  assert.deepEqual(computeCraftMaterialDemand('glass_pane', 16).ingredients, { glass: 6 });
  assert.deepEqual(computeCraftMaterialDemand('iron_door', 3).ingredients, { iron_ingot: 6 });
  assert.deepEqual(computeCraftMaterialDemand('iron_door', 4).ingredients, { iron_ingot: 12 });
  assert.deepEqual(computeCraftMaterialDemand('bucket', 1).ingredients, { iron_ingot: 3 });

  // Multi-recipe choice prefers available ingredients (charcoal over coal for torch)
  const torchDemand = computeCraftMaterialDemand('torch', 4, { stick: 2, charcoal: 2, coal: 0 });
  assert.deepEqual(torchDemand.ingredients, { stick: 1, charcoal: 1 });

  // Same recipe list matches dependencyRecipes
  assert.equal(dependencyRecipes('iron_bars', {})[0].yield, 16);

  // Sequential consumption accumulates across steps: bucket (3) + iron_pickaxe (3) = 6 iron_ingot (not max=3)
  const seqRes = collectMainTaskReservations({
    mainInvocations: [
      { mode: 'playbook', playbook: 'produce', params: { method: 'craft', item: 'bucket', count: 1 } },
      { mode: 'playbook', playbook: 'produce', params: { method: 'craft', item: 'iron_pickaxe', count: 1 } },
    ],
    inventoryCounts: { iron_ingot: 6, stick: 2 },
  });
  assert.equal(seqRes.reservedItems.iron_ingot, 6);
  assert.equal(seqRes.reservedItems.stick, 2);
});

test('B2 E2E: real plan dispatch agrees with recipe & reservation on 6->16/6->3/3->1 and protects main materials during interleave', async (t) => {
  async function runCase({ item, count, material, input, owned, expectDispatched, expectWaitReq }) {
    let now = 100_000;
    const clock = () => now;
    const calls = [];
    const body = new FakeBodyAdapter({
      position: { x: 3, y: 64, z: -2 },
      blockPolicy: new BlockWritePolicy(),
      inventory: { [material]: owned, dirt: 1 },
    });
    const runner = {
      start(opts) {
        calls.push(opts);
        return {
          done: Promise.resolve(makeOk({ playbook: 'produce', item: opts.params.item, confirmed: opts.params.count, remaining: 0 })),
          stop() {},
          softYield() {},
        };
      },
    };
    const core = new DaemonCore({
      body, runner, clock, eventLog: new EventLog({ clock }), ambientChat: false,
      owners: new OwnerRegistry({ owners: ['Alice'], authMode: 'offline' }),
      profileMeta: new Map([['local', { worldKey: WORLD }]]),
      memoryDir: null, tracePath: null, metricsPath: null,
    });
    t.after(() => core.close());
    await core.call('connect', { profile: 'local' });
    core.smeltWatch.recordFromReceipt({
      worldKey: WORLD,
      invocation: { id: 'load', playbook: 'produce', params: { method: 'smelt', item: material, stationPos: FURNACE, count: 3, wait: false } },
      receipt: makeOk({
        playbook: 'produce', reason: 'smelt_loaded', phase: 'smelt_loaded', objective_complete: false, loaded: true,
        item: material, inputItem: input, methodUsed: 'smelt', stationPos: FURNACE, dimension: DIM,
        furnaceType: 'furnace', targetCount: 3, confirmed: 0, remaining: 3, loadedInput: 3,
        fuelUnits: 8, cookTicks: 200, expectedReadyMs: 30_000,
      }),
    });
    const params = { method: 'craft', item, count };
    const reserves = collectMainTaskReservations({ mainInvocations: [{ mode: 'playbook', playbook: 'produce', params }] }).reservedItems;
    const res = await core.call('run_script', {
      request_id: `b2-${item}-${owned}`,
      pipeline: { op: 'start', steps: [{ id: 'craft', playbook: 'produce', params }] },
    });
    const st = await core.call('status', { plan_id: res.plan_id });
    assert.equal(calls.length, expectDispatched, `${item} owned=${owned}`);
    assert.equal(st.blocker?.detail?.required, expectWaitReq, `${item} owned=${owned} waitReq`);
    assert.equal(reserves[material], computeCraftMaterialDemand(item, count).ingredients[material], `${item} reserve parity`);
  }

  await runCase({ item: 'iron_bars', count: 16, material: 'iron_ingot', input: 'raw_iron', owned: 6, expectDispatched: 1, expectWaitReq: undefined });
  await runCase({ item: 'glass_pane', count: 16, material: 'glass', input: 'sand', owned: 6, expectDispatched: 1, expectWaitReq: undefined });
  await runCase({ item: 'iron_door', count: 3, material: 'iron_ingot', input: 'raw_iron', owned: 6, expectDispatched: 1, expectWaitReq: undefined });
  await runCase({ item: 'iron_door', count: 3, material: 'iron_ingot', input: 'raw_iron', owned: 5, expectDispatched: 0, expectWaitReq: 6 });
  await runCase({ item: 'bucket', count: 1, material: 'iron_ingot', input: 'raw_iron', owned: 3, expectDispatched: 1, expectWaitReq: undefined });
  await runCase({ item: 'bucket', count: 1, material: 'iron_ingot', input: 'raw_iron', owned: 2, expectDispatched: 0, expectWaitReq: 3 });

  // Interleave stash protection: when crafting iron_door(3) needs 6 iron_ingot and bag has 5,
  // an interleaved stash of iron_ingot is rejected so all 5 iron_ingot remain in bag!
  let now = 100_000;
  const clock = () => now;
  const body = new FakeBodyAdapter({
    position: { x: 3, y: 64, z: -2 },
    blockPolicy: new BlockWritePolicy(),
    inventory: { iron_ingot: 5, dirt: 4, iron_pickaxe: 1 },
  });
  body.setBlock(FURNACE, { name: 'furnace' });
  body.setBlock(CHEST, { name: 'chest' });
  const dispatched = [];
  const runner = {
    start(opts) {
      dispatched.push(opts);
      if (opts.playbook === 'transfer' && opts.params?.item === 'iron_ingot') {
        body.inventory.iron_ingot = 0;
      }
      return { done: Promise.resolve(makeOk({ playbook: opts.playbook, confirmed: 1, remaining: 0 })), stop() {}, softYield() {} };
    },
  };
  const core = new DaemonCore({
    body, runner, clock, eventLog: new EventLog({ clock }), ambientChat: false,
    owners: new OwnerRegistry({ owners: ['Alice'], authMode: 'offline' }),
    profileMeta: new Map([['local', { worldKey: WORLD }]]),
    memoryDir: null, tracePath: null, metricsPath: null,
  });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });
  core.smeltWatch.recordFromReceipt({
    worldKey: WORLD,
    invocation: { id: 'load', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', stationPos: FURNACE, count: 3, wait: false } },
    receipt: makeOk({
      playbook: 'produce', reason: 'smelt_loaded', phase: 'smelt_loaded', objective_complete: false, loaded: true,
      item: 'iron_ingot', inputItem: 'raw_iron', methodUsed: 'smelt', stationPos: FURNACE, dimension: DIM,
      furnaceType: 'furnace', targetCount: 3, confirmed: 0, remaining: 3, loadedInput: 3,
      fuelUnits: 8, cookTicks: 200, expectedReadyMs: 30_000,
    }),
  });
  await core.call('run_script', {
    request_id: 'b2-protect-stash',
    pipeline: {
      op: 'start',
      steps: [
        { id: 'doors', playbook: 'produce', params: { method: 'craft', item: 'iron_door', count: 3 } },
        { id: 'stash_iron', playbook: 'transfer', params: { mode: 'stash', chestPos: CHEST, item: 'iron_ingot', count: 5 } },
      ],
    },
  });
  assert.equal(dispatched.filter((c) => c.playbook === 'transfer').length, 0, 'transfer must not steal reserved iron_ingot');
  assert.equal(body.inventory.iron_ingot, 5, 'all 5 reserved iron_ingot must remain untouched in bag');
});

test('N16 & C4: unknown craft demand blocks conflicting stash/sort (paper & synthetic unknown) while permitting read-only survey and non-conflicting interleave', async (t) => {
  const runCase = async ({ item, count, bag, candidateStep }) => {
    let now = 300_000;
    const clock = () => now;
    const body = new FakeBodyAdapter({ position: { x: 3, y: 64, z: -2 }, blockPolicy: new BlockWritePolicy(), inventory: { dirt: 4, ...bag } });
    body.setBlock(FURNACE, { name: 'furnace' });
    body.setBlock(CHEST, { name: 'chest' });
    const dispatched = [];
    const runner = {
      start(opts) {
        dispatched.push(opts);
        return { done: Promise.resolve(makeOk({ playbook: opts.playbook, confirmed: 1, remaining: 0 })), stop() {}, softYield() {} };
      },
    };
    const core = new DaemonCore({
      body, runner, clock, eventLog: new EventLog({ clock }), ambientChat: false,
      owners: new OwnerRegistry({ owners: ['Alice'], authMode: 'offline' }),
      profileMeta: new Map([['local', { worldKey: WORLD }]]),
      memoryDir: null, tracePath: null, metricsPath: null,
    });
    t.after(() => core.close());
    await core.call('connect', { profile: 'local' });
    core.smeltWatch.recordFromReceipt({
      worldKey: WORLD,
      invocation: { id: 'load', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', stationPos: FURNACE, count: 8, wait: false } },
      receipt: makeOk({
        playbook: 'produce', reason: 'smelt_loaded', phase: 'smelt_loaded', objective_complete: false, loaded: true,
        item: 'iron_ingot', inputItem: 'raw_iron', methodUsed: 'smelt', stationPos: FURNACE, dimension: DIM,
        furnaceType: 'furnace', targetCount: 8, confirmed: 0, remaining: 8, loadedInput: 8, expectedReadyMs: 30_000,
      }),
    });
    const take = { id: 'take', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', stationPos: FURNACE, count: 8, collectOnly: true } };
    const make = { id: 'make', playbook: 'produce', params: { method: 'craft', item, count } };
    const r = await core.call('run_script', {
      request_id: `n16-${item}-${candidateStep.id}`,
      pipeline: { op: 'start', steps: [take, make, candidateStep] },
    });
    return { dispatched, r };
  };

  // 1. Vanilla paper (not in compact craft catalog -> unknown demand) blocks early stash of sugar_cane
  const paperRes = await runCase({
    item: 'paper', count: 3, bag: { sugar_cane: 3 },
    candidateStep: { id: 'stash', playbook: 'transfer', params: { mode: 'stash', chestPos: CHEST, item: 'sugar_cane', count: 3 } },
  });
  assert.equal(paperRes.dispatched.length, 0, 'unknown paper demand must block early stash');

  // 2. Synthetic test-only unknown item remains blocked even if vanilla catalog grows
  const synthRes = await runCase({
    item: 'mystery_mod_widget', count: 2, bag: { cobblestone: 8 },
    candidateStep: { id: 'sort', playbook: 'transfer', params: { mode: 'sort', chestPos: CHEST } },
  });
  assert.equal(synthRes.dispatched.length, 0, 'unknown synthetic craft demand must block early sort');

  // 3. Positive controls: (a) known craft (bread) permits non-conflicting stash of cobblestone; (b) read-only survey stays eligible alongside unknown craft demand
  const nonConflictRes = await runCase({
    item: 'bread', count: 1, bag: { wheat: 3, cobblestone: 8 },
    candidateStep: { id: 'stash_cobble', playbook: 'transfer', params: { mode: 'stash', chestPos: CHEST, item: 'cobblestone', count: 8 } },
  });
  assert.equal(nonConflictRes.dispatched[0]?.playbook, 'transfer', 'non-conflicting stash must still interleave when main demand is known');

  const body = new FakeBodyAdapter({ position: { x: 3, y: 64, z: -2 }, blockPolicy: new BlockWritePolicy(), inventory: { cobblestone: 8 } });
  body.setEpoch(1);
  body.setBlock(CHEST, { name: 'chest' });
  const surveyVerdict = evaluateInterleaveCandidate(
    { id: 'look_ok', mode: 'playbook', invocation: { mode: 'playbook', playbook: 'survey', params: { center: CHEST } } },
    {
      body, currentEpoch: 1, worldKey: WORLD, dimension: DIM, now: 1000, availableWindowMs: 30_000, returnPos: FURNACE,
      unknownMaterialDemands: [{ item: 'mystery_mod_widget', count: 2, reason: 'unknown_craft_recipe' }],
    },
  );
  assert.equal(surveyVerdict.eligible, true, 'read-only survey must stay eligible alongside unknown craft demand');

  // 4. keepItems overflow rejects rather than silently truncating protected items
  const manyKeep = Array.from({ length: 65 }, (_, i) => `rare_item_${i}`);
  const overflowVerdict = evaluateInterleaveCandidate(
    { id: 'sort_ovf', mode: 'playbook', invocation: { mode: 'playbook', playbook: 'transfer', params: { mode: 'sort', chestPos: CHEST, keepItems: manyKeep } } },
    { body, currentEpoch: 1, worldKey: WORLD, dimension: DIM, now: 1000, availableWindowMs: 30_000, returnPos: FURNACE, reservedItems: { iron_ingot: 4 } },
  );
  assert.equal(overflowVerdict.eligible, false);
  assert.equal(overflowVerdict.reason, 'reserved_keep_items_overflow');
});
