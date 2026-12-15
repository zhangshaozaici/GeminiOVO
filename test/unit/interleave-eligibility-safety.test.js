import test from 'node:test';
import assert from 'node:assert/strict';

import { MCP_TOOLS, normalizePipelineInvocation } from '#dist/contracts/index.js';
import { DaemonCore, EventLog } from '#dist/daemon/index.js';
import { OwnerRegistry } from '#dist/policy/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

const WORLD_KEY = 'world-local';
const FURNACE_POS = { x: 4, y: 64, z: -2 };
const PUBLIC_CHEST_POS = { x: 7, y: 64, z: -2 };
const PRIVATE_CHEST_POS = { x: 10, y: 64, z: -2 };
const UNMARKED_HOME_CHEST_POS = { x: 12, y: 64, z: -2 };
const DOUBLE_LEFT_POS = { x: 13, y: 64, z: 2 };
const DOUBLE_RIGHT_PRIV_POS = { x: 14, y: 64, z: 2 };
const FAR_PUBLIC_CHEST_POS = { x: 120, y: 64, z: -2 };

let rigCounter = 0;

function makeScreenRig(t, {
  inventory,
  inventorySlots,
  position = { x: 3, y: 64, z: -2 },
  expectedReadyMs = 30_000,
  setupBodyAfterConnect,
} = {}) {
  const worldKey = `${WORLD_KEY}-${++rigCounter}`;
  let now = 200_000;
  const clock = () => now;
  const events = new EventLog({ clock });
  const body = new FakeBodyAdapter({
    position,
    ...(inventorySlots ? { inventorySlots } : { inventory: inventory ?? { raw_iron: 3, coal: 2, cobblestone: 12, iron_pickaxe: 1 } }),
  });
  body.setBlock(FURNACE_POS, 'furnace');
  body.setBlock(PUBLIC_CHEST_POS, 'chest');
  body.setBlock(PRIVATE_CHEST_POS, 'chest');
  body.setBlock(UNMARKED_HOME_CHEST_POS, 'chest');
  body.setBlock(DOUBLE_LEFT_POS, 'chest', { facing: 'north', type: 'left' });
  body.setBlock(DOUBLE_RIGHT_PRIV_POS, 'chest', { facing: 'north', type: 'right' });
  body.setBlock(FAR_PUBLIC_CHEST_POS, 'chest');

  const launched = [];
  const runner = {
    start(opts) {
      launched.push({ playbook: opts.playbook, params: structuredClone(opts.params ?? {}) });
      if (opts.playbook === 'produce' && opts.params?.wait === false) {
        return {
          done: Promise.resolve({
            state: 'ok', effects: 'confirmed',
            returned: {
              status: 'ok', playbook: 'produce', reason: 'smelt_loaded', phase: 'smelt_loaded', objective_complete: false,
              loaded: true, item: 'iron_ingot', inputItem: 'raw_iron', methodUsed: 'smelt', stationPos: FURNACE_POS,
              dimension: 'overworld', furnaceType: 'furnace', targetCount: 3, confirmed: 0, remaining: 3,
              loadedInput: 3, fuelUnits: 8, cookTicks: 200, expectedReadyMs, effects: 'confirmed',
            },
          }),
          stop: () => {},
        };
      }
      if (opts.playbook === 'produce' && opts.params?.collectOnly) {
        body.inventory.iron_ingot = 3;
        return {
          done: Promise.resolve({
            state: 'ok', effects: 'confirmed',
            returned: {
              status: 'ok', playbook: 'produce', phase: 'smelt_collected', objective_complete: true, item: 'iron_ingot',
              methodUsed: 'smelt', stationPos: FURNACE_POS, dimension: 'overworld', confirmed: 3,
              confirmedByItem: { iron_ingot: 3 }, remaining: 0, shortfall: 0, effects: 'confirmed',
            },
          }),
          stop: () => {},
        };
      }
      return {
        done: Promise.resolve({ state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: opts.playbook, confirmed: 1, remaining: 0, effects: 'confirmed' } }),
        stop: () => {},
      };
    },
  };

  const core = new DaemonCore({
    body, runner, eventLog: events, clock,
    owners: new OwnerRegistry({ owners: ['Alex'] }),
    profileMeta: new Map([['local', { worldKey }]]),
    memoryDir: null, tracePath: null, metricsPath: null, ambientChat: false,
  });
  t.after(() => core.close());

  core.worldProtectionStore.upsertZoneSync(worldKey, {
    id: 'home-zone', worldKey, dimension: 'overworld', label: 'home',
    min: { x: 0, y: 60, z: -8 }, max: { x: 16, y: 72, z: 8 },
  });
  core.worldProtectionStore.upsertFacilitySync(worldKey, {
    id: 'pub-furnace', worldKey, dimension: 'overworld', label: 'public_furnace', purpose: 'furnace', pos: FURNACE_POS,
  });
  core.worldProtectionStore.upsertFacilitySync(worldKey, {
    id: 'pub-chest', worldKey, dimension: 'overworld', label: 'public_chest', purpose: 'storage', pos: PUBLIC_CHEST_POS,
  });
  core.worldProtectionStore.upsertFacilitySync(worldKey, {
    id: 'far-pub-chest', worldKey, dimension: 'overworld', label: 'far_public_chest', purpose: 'storage', pos: FAR_PUBLIC_CHEST_POS,
  });
  core.worldProtectionStore.upsertPrivateChestSync(worldKey, {
    id: 'priv-single', worldKey, dimension: 'overworld', label: 'owner_private', pos: PRIVATE_CHEST_POS,
  });
  core.worldProtectionStore.upsertPrivateChestSync(worldKey, {
    id: 'priv-double-half', worldKey, dimension: 'overworld', label: 'private_double', pos: DOUBLE_RIGHT_PRIV_POS,
  });

  const connect = async () => {
    await core.call('connect', { profile: 'local' });
    setupBodyAfterConnect?.(body);
  };

  return { core, body, events, launched, connect, advanceTime: (ms) => { now += ms; } };
}

function makeInventoryWithEmptySlots(emptyCount) {
  const slots = new Array(46).fill(null);
  const toFill = 36 - emptyCount;
  for (let i = 0; i < toFill; i++) {
    const slot = 9 + i;
    slots[slot] = i === 0
      ? { slot, name: 'raw_iron', count: 3 }
      : i === 1
        ? { slot, name: 'coal', count: 2 }
        : { slot, name: 'cobblestone', count: 64 };
  }
  return slots;
}

test('No eligible task, smelt-dependent step, explicit after dependency, and strict_order contract/runtime enforcement', async (t) => {
  assert.ok(Buffer.byteLength(JSON.stringify(MCP_TOOLS)) <= 6144, 'MCP_TOOLS must stay <= 6144 B');
  assert.throws(
    () => normalizePipelineInvocation({
      pipeline: {
        op: 'start',
        steps: [
          { id: 's1', playbook: 'survey', params: { kind: 'blocks', target: 'chest' }, after: ['nonexistent'] },
        ],
      },
    }),
    /depends on "nonexistent"/,
  );

  // 1. No eligible task at all ([load, collect, bucket])
  const r1 = makeScreenRig(t);
  await r1.core.call('connect', { profile: 'local' });
  const p1 = await r1.core.call('run_script', {
    request_id: 'no-cand-1',
    pipeline: {
      op: 'start',
      steps: [
        { id: 'load', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, wait: false } },
        { id: 'collect', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, collectOnly: true } },
        { id: 'bucket', playbook: 'produce', params: { method: 'craft', item: 'bucket', count: 1 } },
      ],
    },
  });
  assert.equal(p1.plan_state, 'needs_attention');
  assert.equal(p1.blocker?.reason, 'awaiting_smelt_checkback');
  assert.equal(p1.blocker?.detail?.interleave_skipped_reason, 'depends_on_smelt_output');
  assert.equal(r1.launched.length, 1);

  // 2. Plan-level strict_order: true preserves exact order (no early organize!)
  const r2 = makeScreenRig(t);
  await r2.core.call('connect', { profile: 'local' });
  const p2 = await r2.core.call('run_script', {
    request_id: 'strict-plan-1',
    pipeline: {
      op: 'start',
      strict_order: true,
      steps: [
        { id: 'load', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, wait: false } },
        { id: 'collect', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, collectOnly: true } },
        { id: 'bucket', playbook: 'produce', params: { method: 'craft', item: 'bucket', count: 1 } },
        { id: 'organize', playbook: 'transfer', params: { mode: 'sort', chestPos: PUBLIC_CHEST_POS } },
      ],
    },
  });
  assert.equal(p2.plan_state, 'needs_attention');
  assert.equal(p2.blocker?.detail?.interleave_skipped_reason, 'strict_order');
  assert.equal(r2.launched.length, 1);

  // 3. Step-level strict_order and explicit `after: ['bucket']` both block early execution
  const r3 = makeScreenRig(t);
  await r3.core.call('connect', { profile: 'local' });
  const p3 = await r3.core.call('run_script', {
    request_id: 'strict-step-1',
    pipeline: {
      op: 'start',
      steps: [
        { id: 'load', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, wait: false } },
        { id: 'collect', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, collectOnly: true } },
        { id: 'bucket', playbook: 'produce', params: { method: 'craft', item: 'bucket', count: 1 } },
        { id: 'org_locked', strict_order: true, playbook: 'transfer', params: { mode: 'sort', chestPos: PUBLIC_CHEST_POS } },
        { id: 'org_after', after: ['bucket'], playbook: 'transfer', params: { mode: 'sort', chestPos: PUBLIC_CHEST_POS } },
      ],
    },
  });
  assert.equal(p3.plan_state, 'needs_attention');
  assert.equal(r3.launched.length, 1);
  const cands = p3.blocker?.detail?.interleave_candidates ?? [];
  assert.equal(cands.find((c) => c.step_id === 'org_locked')?.reason, 'strict_order');
  assert.equal(cands.find((c) => c.step_id === 'org_after')?.reason, 'explicit_step_dependency');
});

test('Protection & private chests: blocks single private chest, double-chest with private partner, and unmarked home-zone chest', async (t) => {
  const rig = makeScreenRig(t);
  await rig.core.call('connect', { profile: 'local' });

  const res = await rig.core.call('run_script', {
    request_id: 'priv-block-1',
    pipeline: {
      op: 'start',
      steps: [
        { id: 'load', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, wait: false } },
        { id: 'collect', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, collectOnly: true } },
        { id: 'org_priv', playbook: 'transfer', params: { mode: 'sort', chestPos: PRIVATE_CHEST_POS } },
        { id: 'org_double', playbook: 'transfer', params: { mode: 'sort', chestPos: DOUBLE_LEFT_POS } },
        { id: 'org_unmarked', playbook: 'transfer', params: { mode: 'sort', chestPos: UNMARKED_HOME_CHEST_POS } },
      ],
    },
  });

  assert.equal(res.plan_state, 'needs_attention');
  assert.equal(rig.launched.length, 1, 'none of the unauthorized/private chests may be touched');
  const cands = res.blocker?.detail?.interleave_candidates ?? [];
  assert.equal(cands.find((c) => c.step_id === 'org_priv')?.reason, 'private_container');
  assert.equal(cands.find((c) => c.step_id === 'org_double')?.reason, 'private_container');
  assert.equal(cands.find((c) => c.step_id === 'org_unmarked')?.reason, 'protected_region');
});

test('Insufficient free slots, reserved material conflict, unverifiable target, and insufficient travel+work+settle+return time skip interleaving', async (t) => {
  // 1. Only 1 free slot left (needs 1 for smelt output + 1 working slot for sort = 2)
  const slotRig = makeScreenRig(t, { inventorySlots: makeInventoryWithEmptySlots(1) });
  await slotRig.core.call('connect', { profile: 'local' });
  const slotRes = await slotRig.core.call('run_script', {
    request_id: 'slot-1',
    pipeline: {
      op: 'start',
      steps: [
        { id: 'load', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, wait: false } },
        { id: 'collect', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, collectOnly: true } },
        { id: 'organize', playbook: 'transfer', params: { mode: 'sort', chestPos: PUBLIC_CHEST_POS } },
      ],
    },
  });
  assert.equal(slotRes.plan_state, 'needs_attention');
  assert.equal(slotRes.blocker?.detail?.interleave_skipped_reason, 'insufficient_free_slots');
  assert.equal(slotRig.launched.length, 1);

  // 2. Reserved material conflict, missing chestPos (unverifiable target), and far chest (insufficient time window)
  const mixRig = makeScreenRig(t, { expectedReadyMs: 25_000 });
  await mixRig.core.call('connect', { profile: 'local' });
  const mixRes = await mixRig.core.call('run_script', {
    request_id: 'mix-skip-1',
    pipeline: {
      op: 'start',
      steps: [
        { id: 'load', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, wait: false } },
        { id: 'collect', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, collectOnly: true } },
        { id: 'stash_coal', playbook: 'transfer', params: { mode: 'stash', item: 'coal', count: 2, chestPos: PUBLIC_CHEST_POS } },
        { id: 'blind_sort', playbook: 'transfer', params: { mode: 'sort' } },
        { id: 'far_sort', playbook: 'transfer', params: { mode: 'sort', chestPos: FAR_PUBLIC_CHEST_POS } },
      ],
    },
  });
  assert.equal(mixRes.plan_state, 'needs_attention');
  assert.equal(mixRig.launched.length, 1);
  const cands = mixRes.blocker?.detail?.interleave_candidates ?? [];
  assert.equal(cands.find((c) => c.step_id === 'stash_coal')?.reason, 'conflicts_with_reserved_material');
  assert.equal(cands.find((c) => c.step_id === 'blind_sort')?.reason, 'unverifiable_target_pos');
  assert.equal(cands.find((c) => c.step_id === 'far_sort')?.reason, 'insufficient_time_window');
});

test('Unsettled handoff state (open container window, cursor item, cursorUnknown, active write fence) blocks task switching', async (t) => {
  const cases = [
    {
      name: 'open_container_window',
      setupBody(body) {
        body.inspectWindow = () => ({ epoch: body.epoch, isPlayerInventory: false, id: 5, type: 'furnace', cursor: null });
      },
      expectedReason: 'open_container_window',
    },
    {
      name: 'cursor_holding_item',
      setupBody(body) {
        body.cursor = { name: 'cobblestone', count: 4 };
      },
      expectedReason: 'cursor_holding_item',
    },
    {
      name: 'cursor_unknown',
      setupBody(body) {
        const origSnap = body.slotSnapshot.bind(body);
        body.slotSnapshot = () => ({ ...origSnap(), cursorUnknown: true });
      },
      expectedReason: 'cursor_unknown',
    },
    {
      name: 'unconfirmed_write_fence',
      setupBody(body) {
        body.hasActiveWriteFence = () => true;
      },
      expectedReason: 'unconfirmed_write_fence',
    },
  ];

  for (const tc of cases) {
    const rig = makeScreenRig(t, { setupBodyAfterConnect: tc.setupBody });
    await rig.connect();
    const res = await rig.core.call('run_script', {
      request_id: `unsettled-${tc.name}`,
      pipeline: {
        op: 'start',
        steps: [
          { id: 'load', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, wait: false } },
          { id: 'collect', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, collectOnly: true } },
          { id: 'organize', playbook: 'transfer', params: { mode: 'sort', chestPos: PUBLIC_CHEST_POS } },
        ],
      },
    });
    assert.equal(res.plan_state, 'needs_attention', tc.name);
    assert.equal(res.blocker?.detail?.interleave_skipped_reason, tc.expectedReason, tc.name);
    assert.equal(rig.launched.length, 1, `${tc.name}: must not switch to organize when unsettled`);
    assert.ok(rig.events.rows.some((r) => r.event.type === 'interleave_skipped' && r.event.reason === tc.expectedReason), tc.name);
  }
});
