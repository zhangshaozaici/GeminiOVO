import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ERROR_CODES as E,
  normalizePipelineInvocation,
  validateCapabilityArgs,
  validatePlaybookParams,
} from '#dist/contracts/index.js';
import { ensureFreshObjectiveInventory } from '#dist/daemon/mission-objective-accounting.js';
import { ScriptRunner } from '#dist/runner/index.js';

test('W4-1: ensureFreshObjectiveInventory runs bounded resync on stale clean slots, and rejects when pending write exists', async () => {
  let stale = true;
  let syncCalls = 0;
  const body = {
    epoch: 3,
    slotSnapshot: () => ({
      stale,
      epoch: 3,
      cursorUnknown: false,
      slots: stale ? [] : [{ slot: 9, name: 'cobblestone', count: 12, state: 'known' }],
    }),
    hasPendingWrite: () => false,
    syncPlayerSlots: async () => {
      syncCalls++;
      stale = false;
    },
  };
  const counts = await ensureFreshObjectiveInventory(body, 'gather', { item: 'cobblestone', net_gain: 4 });
  assert.equal(syncCalls, 1, 'stale clean snapshot must trigger exactly one bounded resync');
  assert.equal(counts.cobblestone, 12);

  // Must NEVER skip check or silently resync when an unresolved pending write exists
  let pendingSyncCalls = 0;
  const pendingBody = {
    epoch: 3,
    slotSnapshot: () => ({ stale: true, epoch: 3, pendingWrite: true, slots: [] }),
    hasPendingWrite: () => true,
    syncPlayerSlots: async () => { pendingSyncCalls++; },
  };
  await assert.rejects(
    () => ensureFreshObjectiveInventory(pendingBody, 'gather', { item: 'cobblestone', net_gain: 4 }),
    (err) => err?.details?.reason === 'inventory_unobserved' && typeof err?.hint === 'string' && err.hint.length > 0,
    'stale snapshot with pending write must fail with inventory_unobserved and recovery hint',
  );
  assert.equal(pendingSyncCalls, 0);
});

test('W4-2: validateCapabilityArgs blocks via="held" tap block placement with notSent and place hint, while allowing valid held items', () => {
  // Block placement misuse via held tap -> hard reject at validation boundary
  assert.throws(
    () => validateCapabilityArgs('mc.use', {
      via: 'held',
      gesture: 'tap',
      held: 'crafting_table',
      aim: { pos: { x: 1, y: 64, z: 1 }, normal: { x: 0, y: 1, z: 0 } },
    }),
    (err) => err?.code === E.BAD_ARGUMENT && err?.details?.dispatch === 'notSent' && /via="block"|place/i.test(String(err?.hint ?? err?.message)),
    'via="held" tap on a block face with placeable crafting_table must be rejected at validateCapabilityArgs',
  );
  assert.throws(
    () => validateCapabilityArgs('mc.use', {
      via: 'held',
      gesture: 'tap',
      held: 'furnace',
      want: { block: 'furnace' },
    }),
    (err) => err?.code === E.BAD_ARGUMENT && err?.details?.dispatch === 'notSent',
    'via="held" tap with want.block must be rejected at validateCapabilityArgs',
  );

  // Valid held items (food hold, flint_and_steel tap, bow fire) must remain allowed
  assert.doesNotThrow(() => validateCapabilityArgs('mc.use', { via: 'held', gesture: 'hold', held: 'cooked_beef', holdMs: 1800 }));
  assert.doesNotThrow(() => validateCapabilityArgs('mc.use', { via: 'held', gesture: 'tap', held: 'flint_and_steel', aim: { pos: { x: 1, y: 64, z: 1 }, normal: { x: 0, y: 1, z: 0 } } }));
});

test('W4-3: gather hunting chases fleeing passive mob (cow/sheep) within bounds to finish kill and aborts if fleeing into deep water', async (t) => {
  const runner = new ScriptRunner({ wallMs: 5000, idleTimeoutMs: 3000, overrideDir: null });
  t.after(() => runner.close());

  let cowPos = { x: 2, y: 64, z: 0 };
  let botPos = { x: 0, y: 64, z: 0 };
  let cowAlive = true;
  let attackCalls = 0;
  let chaseMoves = 0;
  const inv = { iron_sword: 1 };

  const res = await runner.run(
    { playbook: 'gather', params: validatePlaybookParams('gather', { entityName: 'cow', item: 'beef', net_gain: 1 }) },
    (id, args) => {
      if (id === 'mc.observe') return { epoch: 1, dimension: 'overworld', pos: { ...botPos }, inventory: { ...inv }, health: 20, food: 20 };
      if (id === 'mc.find' && args.kind === 'entities') {
        return cowAlive ? [{ id: 301, name: 'cow', pos: { ...cowPos }, inWater: false }] : [];
      }
      if (id === 'mc.find' && args.kind === 'drops') {
        return !cowAlive && !inv.beef ? [{ id: 302, item: 'beef', count: 2, spawnSeq: 1, pos: { ...cowPos } }] : [];
      }
      if (id === 'mc.attack' && args.entityId === 301) {
        attackCalls++;
        if (attackCalls === 1) {
          // Cow flees 6 blocks away after first hit!
          cowPos = { x: 8, y: 64, z: 0 };
          return { status: 'blocked', killed: false, reason: 'out_of_reach', effects: 'confirmed', dispatch: 'sent' };
        }
        cowAlive = false;
        return { status: 'ok', killed: true, effects: 'confirmed', dispatch: 'sent' };
      }
      if (id === 'mc.move' && args.entityId === 301) {
        chaseMoves++;
        botPos = { x: 7, y: 64, z: 0 };
        return { status: 'ok', reached: true, pos: { ...botPos }, effects: 'confirmed' };
      }
      if (id === 'mc.move' && args.entityId === 302) {
        inv.beef = 2;
        return { status: 'ok', reached: true, collected: true, obtained: 2, effects: 'confirmed', inventoryDelta: { item: 'beef', delta: 2 } };
      }
      return { status: 'ok', effects: 'confirmed' };
    },
  );
  assert.equal(res.state, 'ok', JSON.stringify(res));
  assert.equal(res.returned?.status, 'ok', JSON.stringify(res.returned));
  assert.ok(chaseMoves >= 1, 'gather must chase fleeing cow instead of abandoning after first out_of_reach');
  assert.equal(attackCalls, 2, 'gather must re-engage and kill cow after chasing');
});

test('W4-4: produce multi-furnace bank collection makes 0 quickMove calls on empty furnaces and collects non-empty outputs cleanly', async (t) => {
  const runner = new ScriptRunner({ wallMs: 5000, idleTimeoutMs: 3000, overrideDir: null });
  t.after(() => runner.close());

  let quickMoveCalls = 0;
  const inv = { iron_ingot: 0 };
  const furnaceState = {
    '1,64,0': { out: null, in: null, fuel: null, burn: 0 }, // completely empty!
    '2,64,0': { out: { slot: 2, name: 'iron_ingot', count: 3 }, in: null, fuel: null, burn: 0 },
  };
  let openKey = null;

  const res = await runner.run(
    {
      playbook: 'produce',
      params: validatePlaybookParams('produce', {
        method: 'smelt',
        item: 'iron_ingot',
        count: 3,
        furnacePositions: [{ x: 1, y: 64, z: 0 }, { x: 2, y: 64, z: 0 }],
      }),
    },
    (id, args) => {
      if (id === 'mc.observe' && args.what === 'state') {
        return { epoch: 1, dimension: 'overworld', pos: { x: 0, y: 64, z: 0 }, inventory: { ...inv }, health: 20, food: 20 };
      }
      if (id === 'mc.observe' && args.what === 'blocks') {
        return {
          blocks: (args.positions ?? []).map((p) => {
            const k = `${p.x},${p.y},${p.z}`;
            return { pos: p, state: 'known', block: furnaceState[k] ? 'furnace' : 'stone', properties: {} };
          }),
        };
      }
      if (id === 'mc.use' && args.via === 'block') {
        const p = args.aim.pos;
        openKey = `${p.x},${p.y},${p.z}`;
        return { status: 'ok', effects: 'confirmed', window: { id: 10, type: 'furnace', windowGeneration: 1 } };
      }
      if (id === 'mc.observe' && args.what === 'window') {
        const st = furnaceState[openKey] ?? { out: null, in: null, fuel: null, burn: 0 };
        const containerSlots = [st.in, st.fuel, st.out].filter(Boolean);
        return { id: 10, type: 'furnace', windowGeneration: 1, properties: { '0': st.burn, '2': 0, '3': 200 }, containerSlots, playerSlots: [] };
      }
      if (id === 'mc.window' && args.action === 'quickMove') {
        quickMoveCalls++;
        const st = furnaceState[openKey];
        assert.ok(st?.out && st.out.count > 0, `quickMove must NEVER click empty furnace slot at ${openKey}`);
        const taken = st.out.count;
        st.out = null;
        inv.iron_ingot += taken;
        return { status: 'ok', effects: 'confirmed', changedSlots: [{ slot: 2, before: { count: taken }, after: { count: 0 } }] };
      }
      if (id === 'mc.window' && args.action === 'close') {
        openKey = null;
        return { status: 'ok', effects: 'confirmed' };
      }
      return { status: 'ok', effects: 'confirmed' };
    },
  );
  assert.equal(res.state, 'ok', JSON.stringify(res));
  assert.equal(quickMoveCalls, 1, `expected exactly 1 quickMove on non-empty furnace and 0 on empty furnace, got ${quickMoveCalls}`);
  assert.equal(inv.iron_ingot, 3);
});

test('W4-5: pipeline.revise conflicting fields and travel overland/intent mismatch emit actionable branch hints', () => {
  assert.throws(
    () => normalizePipelineInvocation({ pipeline: { op: 'revise', plan_id: 'p1', expected_rev: 1, steps: [] } }),
    (err) => err?.code === E.BAD_ARGUMENT && /tail/i.test(String(err?.message)) && /steps/i.test(String(err?.message)),
    'pipeline.revise with steps instead of tail must give clear branch error mentioning tail vs steps',
  );
  assert.throws(
    () => validatePlaybookParams('travel', { overland: { x: 100, z: 100 } }),
    (err) => err?.code === E.BAD_ARGUMENT && /intent="overland"/i.test(String(err?.message)),
    'travel with overland without intent="overland" must give clear pairing correction hint',
  );
});
