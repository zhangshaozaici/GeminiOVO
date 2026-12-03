import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { planRoomClear } from '../../dist/body/inventory/capacity.js';
import { TerrainView } from '../../dist/body/navigation/terrain.js';
import { ActionTxnManager } from '../../dist/body/action-txn.js';
import * as blockUse from '../../dist/body/v5/use/block-and-entity-use.js';
import { PLAYBOOK_MODULES, createHelpers } from '../../dist/runner/playbooks/index.js';

function runPb(id, params, mc) {
  return PLAYBOOK_MODULES[id].run(params, {
    mc,
    helpers: createHelpers(mc),
    budget: { nearLimit: () => false, remainingWallMs: () => 60000 },
  });
}

function makeFullStorage(item = { name: 'cobblestone', count: 64 }) {
  const slots = new Array(46).fill(null);
  for (let i = 9; i <= 44; i++) slots[i] = { ...item, slot: i };
  return slots;
}

test('V7-E1 | drop selects smallest sufficient slot or spans multiple partial slots without missing_item', async () => {
  // 1) Partial stack (4) in slot 9 + full stack (64) in slot 10; drop 32 by name must pick slot 10
  const body1 = new FakeBodyAdapter({
    inventorySlots: {
      9: { name: 'cobblestone', count: 4 },
      10: { name: 'cobblestone', count: 64 },
    },
  });
  await body1.connect('local', 1);
  const res1 = body1.drop({ item: 'cobblestone', count: 32 }, {});
  assert.equal(res1.status, 'ok');
  assert.equal(res1.effects, 'confirmed');
  assert.equal(res1.count, 32);
  assert.equal(body1.count('cobblestone'), 36);

  // 2) Fragmented stacks (20 in slot 9 + 20 in slot 10); drop 32 by name must span both slots
  const body2 = new FakeBodyAdapter({
    inventorySlots: {
      9: { name: 'cobblestone', count: 20 },
      10: { name: 'cobblestone', count: 20 },
    },
  });
  await body2.connect('local', 1);
  const res2 = body2.drop({ item: 'cobblestone', count: 32 }, {});
  assert.equal(res2.status, 'ok');
  assert.equal(res2.effects, 'confirmed');
  assert.equal(res2.count, 32);
  assert.equal(body2.count('cobblestone'), 8);
});

test('V7-E2 | planRoomClear allows selfClearingThrow in 1x2 narrow tunnel with clearDist >= 3', () => {
  const blocks = {};
  for (let x = -5; x <= 5; x++) {
    for (let z = -5; z <= 5; z++) {
      for (let y = 64; y <= 66; y++) blocks[`${x},${y},${z}`] = 'stone';
    }
  }
  for (const [x, z] of [[0, 0], [1, 0], [2, 0], [3, 0]]) {
    blocks[`${x},64,${z}`] = 'air';
    blocks[`${x},65,${z}`] = 'air';
  }
  const longTunnel = new TerrainView({
    blockAt: (p) => {
      const k = `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
      if (Object.hasOwn(blocks, k)) return { name: blocks[k] };
      return Math.floor(p.y) <= 63 ? { name: 'stone' } : { name: 'air' };
    },
  });
  const clear = planRoomClear({
    ledger: makeFullStorage({ name: 'cobblestone', count: 64 }),
    terrain: longTunnel,
    pos: { x: 0.5, y: 64, z: 0.5 },
    requireStepAway: true,
  });
  assert.equal(clear.ok, true);
  assert.equal(clear.selfClearingThrow, true);
});

test('V7-E3 | bed headPos resolution, ActionTxn actionBar vanilla keys, and multiplayer bounded sleep poll', async () => {
  const bedTerrain = new TerrainView({
    blockAt: (p) => {
      const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
      if (x === 5 && y === 64 && z === 5) return { name: 'red_bed', properties: { part: 'foot', facing: 'north' } };
      if (x === 5 && y === 64 && z === 4) return { name: 'red_bed', properties: { part: 'head', facing: 'north' } };
      return y <= 63 ? { name: 'stone' } : { name: 'air' };
    },
  });
  assert.equal(typeof blockUse.resolveBedHeadPos, 'function');
  const head = blockUse.resolveBedHeadPos(bedTerrain, { x: 5, y: 64, z: 5 });
  assert.deepEqual(head, { x: 5, y: 64, z: 4 });

  const rawBot = Object.assign(new EventEmitter(), { game: { dimension: 'overworld' } });
  const body = Object.assign(new EventEmitter(), { epoch: 1, bot: rawBot, session: { bot: rawBot }, dimension: () => 'overworld' });
  const mgr = new ActionTxnManager({ body, defaultTimeoutMs: 500, settleMs: 100 });
  const resReject = await mgr.run(
    { epoch: 1, dimension: 'overworld', trackSleep: true, match: (obs) => Boolean(obs.slept), timeoutMs: 300 },
    () => { setImmediate(() => rawBot.emit('actionBar', { translate: 'block.minecraft.bed.no_sleep' })); }
  );
  assert.equal(resReject.status, 'blocked');
  assert.equal(resReject.effects, 'confirmed');
  assert.equal(resReject.reason, 'not_night_or_thunder');

  const resMonsters = await mgr.run(
    { epoch: 1, dimension: 'overworld', trackSleep: true, match: (obs) => Boolean(obs.slept), timeoutMs: 300 },
    () => { setImmediate(() => rawBot.emit('actionBar', { translate: 'block.minecraft.bed.not_safe' })); }
  );
  assert.equal(resMonsters.status, 'blocked');
  assert.equal(resMonsters.effects, 'confirmed');
  assert.equal(resMonsters.reason, 'monsters_nearby');

  let observeCalls = 0;
  const mockMc = {
    observe: async ({ what }) => {
      observeCalls++;
      if (what === 'state') {
        return {
          pos: { x: 0, y: 64, z: 0 }, health: 20, food: 20, inventory: {}, equipment: {},
          dimension: 'overworld', bedWorks: true, isSleeping: observeCalls >= 2,
          env: { dayPhase: 'night', weather: 'clear' }, time: { isDay: false },
        };
      }
      return { blocks: [], playerSlots: [], armorSlots: [] };
    },
    find: async ({ kind }) => (kind === 'blocks' ? [{ pos: { x: 2, y: 64, z: 0 }, name: 'red_bed' }] : []),
    use: async () => ({ status: 'ok', effects: 'confirmed', dispatch: 'sent' }),
    wait: async () => ({ status: 'ok' }),
    say: async () => ({ status: 'ok' }),
  };
  const restRes = await runPb('sustain', { needs: ['rest'], sleepWaitMs: 20, silent: true }, mockMc);
  assert.equal(restRes.status, 'ok');
  assert.equal(restRes.sleeping, true);
  assert.equal(restRes.nightSkipped, false);
  assert.equal(restRes.note, 'waiting_other_players');
});

test('V7-E4 | produce(smelt) prioritizes in-furnace input when bag has 0 and increments no-fuel counter even when output has items', async () => {
  let pollStep = 0;
  const mockMcA = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, health: 20, food: 20, inventory: {}, equipment: {} };
      if (what === 'window') {
        pollStep++;
        if (pollStep <= 2) {
          return {
            id: 7, windowGeneration: 1, type: 'minecraft:furnace', inventoryStart: 3,
            properties: { 0: 1200, 2: 100, 3: 200 },
            containerSlots: [{ slot: 0, name: 'mutton', count: 3 }, { slot: 1, name: 'coal', count: 1 }],
            playerSlots: [],
          };
        }
        return {
          id: 7, windowGeneration: 1, type: 'minecraft:furnace', inventoryStart: 3,
          properties: { 0: 800, 2: 0, 3: 200 },
          containerSlots: [{ slot: 2, name: 'cooked_mutton', count: 3 }],
          playerSlots: [],
        };
      }
      return { blocks: [{ pos: { x: 1, y: 63, z: 0 }, state: 'known', block: 'stone' }] };
    },
    find: async ({ kind }) => (kind === 'blocks' ? [{ pos: { x: 1, y: 64, z: 0 }, name: 'furnace', distance: 1 }] : []),
    use: async () => ({ status: 'ok', effects: 'confirmed', windowId: 7, windowGeneration: 1 }),
    window: async ({ action }) => {
      if (action === 'quickMove') return { status: 'ok', effects: 'confirmed', changedSlots: [{ slot: 2, before: { count: 3 }, after: { count: 0 } }] };
      return { status: 'ok', effects: 'confirmed' };
    },
    wait: async () => ({ status: 'ok' }),
    say: async () => ({ status: 'ok' }),
  };
  const smeltResA = await runPb('produce', { method: 'smelt', input: 'mutton', count: 3, pollMs: 1, maxPolls: 5, silent: true }, mockMcA);
  assert.equal(smeltResA.status, 'ok');
  assert.equal(smeltResA.confirmed, 3);

  let waitCalls = 0;
  let extracted = false;
  const mockMcB = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, health: 20, food: 20, inventory: {}, equipment: {} };
      if (what === 'window') {
        return {
          id: 8, windowGeneration: 1, type: 'minecraft:furnace', inventoryStart: 3,
          properties: { 0: 0, 2: 0, 3: 200 },
          containerSlots: [
            { slot: 0, name: 'mutton', count: 2 },
            ...(!extracted ? [{ slot: 2, name: 'cooked_mutton', count: 1 }] : []),
          ],
          playerSlots: [],
        };
      }
      return { blocks: [{ pos: { x: 1, y: 63, z: 0 }, state: 'known', block: 'stone' }] };
    },
    find: async ({ kind }) => (kind === 'blocks' ? [{ pos: { x: 1, y: 64, z: 0 }, name: 'furnace', distance: 1 }] : []),
    use: async () => ({ status: 'ok', effects: 'confirmed', windowId: 8, windowGeneration: 1 }),
    window: async ({ action }) => {
      if (action === 'quickMove') {
        extracted = true;
        return { status: 'ok', effects: 'confirmed', changedSlots: [{ slot: 2, before: { count: 1 }, after: { count: 0 } }] };
      }
      return { status: 'ok', effects: 'confirmed' };
    },
    wait: async () => { waitCalls++; return { status: 'ok' }; },
    say: async () => ({ status: 'ok' }),
  };
  const smeltResB = await runPb('produce', { method: 'smelt', input: 'mutton', count: 3, pollMs: 1, maxPolls: 20, silent: true }, mockMcB);
  assert.ok(waitCalls <= 3, `expected early exit on no_fuel despite output slot item, got ${waitCalls} waits`);
  assert.equal(smeltResB.confirmed, 1);
  assert.equal(smeltResB.reason, 'no_fuel');
});

test('V7-E5 | sustain splits chest peek budgets by category, flags raw_food_needs_smelt, and placeStation supports 3D y+1 ledge', async () => {
  const mockRawFood = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, health: 16, food: 6, inventory: { mutton: 4 }, equipment: {} };
      return { blocks: [], playerSlots: [], armorSlots: [] };
    },
    find: async () => [],
    say: async () => ({ status: 'ok' }),
  };
  const rawRes = await runPb('sustain', { needs: ['food'], allowChestSearch: false, allowDrops: false, silent: true }, mockRawFood);
  assert.equal(rawRes.status, 'escalate');
  assert.equal(rawRes.deficits?.[0]?.reason, 'raw_food_needs_smelt');

  let placedAim = null;
  const mock3D = {
    observe: async ({ what, positions }) => {
      if (what === 'state') {
        return { pos: { x: 0.5, y: 64, z: 0.5 }, health: 20, food: 20, inventory: { crafting_table: 1, cobblestone: 3, stick: 2 }, equipment: {} };
      }
      if (what === 'blocks') {
        return {
          blocks: (positions ?? []).map((p) => {
            if (p.x === 1 && p.y === 64 && p.z === 0) return { pos: p, state: 'known', block: 'furnace' };
            if (p.x === 1 && p.y === 65 && p.z === 0) return { pos: p, state: 'known', block: 'air' };
            return { pos: p, state: 'known', block: 'stone' };
          }),
        };
      }
      return { playerSlots: [], armorSlots: [] };
    },
    find: async ({ kind, name }) => {
      if (kind === 'recipes' && name === 'stone_pickaxe') {
        return { recipes: [{ name: 'stone_pickaxe', requiresTable: true, yield: 1, ingredients: { cobblestone: 3, stick: 2 } }] };
      }
      return [];
    },
    equip: async () => ({ status: 'ok', effects: 'confirmed', equipped: true }),
    use: async ({ aim, want }) => {
      if (want?.block === 'crafting_table') { placedAim = aim; return { status: 'ok', effects: 'confirmed' }; }
      return { status: 'ok', effects: 'confirmed' };
    },
    window: async () => ({ status: 'ok', effects: 'confirmed' }),
    say: async () => ({ status: 'ok' }),
  };
  await runPb('sustain', { needs: ['tool'], minToolTier: 2, allowChestSearch: false, allowDrops: false, silent: true }, mock3D);
  assert.ok(placedAim, 'expected placeStation to place crafting_table on y+1 furnace top');
  assert.deepEqual(placedAim.pos, { x: 1, y: 64, z: 0 });
});
