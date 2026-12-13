import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BlueprintManager, MissionSupervisor } from '#dist/daemon/index.js';
import { ScriptRunner } from '#dist/runner/index.js';
import { validatePlaybookParams } from '#dist/contracts/index.js';

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-ovo-w3-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function keyOf(p) {
  return `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
}

test('W3-1a: cabin_home foundation gate blocks capping walls before foundation, unifies inspect/planNextSlice, reads slotSnapshot().slots, and protects containers on replaceMismatched', async (t) => {
  const dir = makeTempDir(t);
  const mgr = new BlueprintManager({ dir });
  const origin = { x: 0, y: 72, z: 0 };
  await mgr.create('w_cabin', {
    id: 'cabin_home',
    template: 'cabin',
    origin,
    size: { x: 7, z: 7 },
    roof: 'gable',
    style: 'oak_cobble',
  });

  // Simulate 13759 step 657: 49 foundation cells occupied by dirt/grass_block, plus a chest & crafting_table on foundation
  const worldBlocks = new Map();
  for (let x = 0; x < 7; x++) {
    for (let z = 0; z < 7; z++) {
      worldBlocks.set(`${x},72,${z}`, { block: 'dirt', props: {} });
    }
  }
  worldBlocks.set('0,72,0', { block: 'chest', props: {} });
  worldBlocks.set('1,72,0', { block: 'crafting_table', props: {} });

  // Body provides slotSnapshot().slots (matching driver-world.ts contract) instead of .items, and empty snapshot.inventory
  const inv = { cobblestone: 128, oak_planks: 256, oak_log: 64, oak_stairs: 64, oak_slab: 32, glass_pane: 16, oak_door: 2, torch: 16, dirt: 64 };
  const makeBody = () => ({
    epoch: 1,
    snapshot: () => ({ pos: { x: -2, y: 72, z: 3 }, inventory: {}, dimension: 'overworld', health: 20, food: 20 }),
    slotSnapshot: () => ({
      stale: false,
      slots: Object.entries(inv).map(([name, count], idx) => ({ slot: 9 + idx, name, count, state: 'known' })),
    }),
    authoritativeCount: () => 0,
    observeBlocks: ({ positions }) => ({
      blocks: positions.map((pos) => {
        const e = worldBlocks.get(keyOf(pos));
        return e
          ? { pos, state: 'known', block: e.block, properties: e.props }
          : { pos, state: 'known', block: 'air', properties: {} };
      }),
    }),
  });
  const body = makeBody();
  const snap = body.snapshot();

  // 1) inspect must read slotSnapshot().slots (zero missing materials!) and agree with planNextSlice phase
  const info = await mgr.inspect('w_cabin', 'cabin_home', { body, snapshot: snap });
  assert.deepEqual(info.missingMaterials, {}, `slotSnapshot().slots must be counted (got missing=${JSON.stringify(info.missingMaterials)})`);
  assert.notEqual(info.nextPhase, 'scaffold_place', 'must never advertise scaffold_place while Y72 foundation is unfinished');
  assert.ok(Array.isArray(info.hardConflicts) && info.hardConflicts.length >= 1, 'inspect must expose hardConflicts sample');

  // 2) planNextSlice without replaceMismatched must NEVER place Y73-75 walls over unfinished Y72 foundation
  const sliceNoReplace = await mgr.planNextSlice('w_cabin', { blueprintId: 'cabin_home', body, snapshot: snap });
  assert.equal(sliceNoReplace.phase, info.nextPhase, `inspect.nextPhase (${info.nextPhase}) and planNextSlice.phase (${sliceNoReplace.phase}) must be identical`);
  if (sliceNoReplace.sliceCells?.length) {
    assert.ok(sliceNoReplace.sliceCells.every((c) => c.pos.y === origin.y), 'must never emit Y73+ wall cells while Y72 foundation has unresolved cells');
  }

  // 3) MissionSupervisor must forward replaceMismatched: true into the slice params, while excluding protected chest/crafting_table
  let seenPlaceParams = null;
  const sup = new MissionSupervisor({
    getRunner: () => ({
      start(invoc) {
        seenPlaceParams = invoc.params;
        return {
          done: Promise.resolve({
            state: 'ok',
            effects: 'confirmed',
            api_calls: 1,
            stdout: '',
            stderr: '',
            returned: { status: 'escalate', reason: 'test_stop', playbook: 'place', confirmed: 0, remaining: 1 },
            truncated: {},
          }),
        };
      },
    }),
    getBody: () => body,
    getBlueprintManager: () => mgr,
    getWorldKey: () => 'w_cabin',
  });
  await sup.start({ playbook: 'place', params: { blueprintId: 'cabin_home', replaceMismatched: true } }, { dispatch: () => ({}) }).done;
  assert.equal(seenPlaceParams?.replaceMismatched, true, 'mission-blueprint-slicer must forward replaceMismatched: true');
  assert.ok(seenPlaceParams.cells.every((c) => c.pos.y === origin.y), 'foundation phase slice must stay on Y72');
  assert.equal(seenPlaceParams.cells.some((c) => c.pos.x === 0 && c.pos.z === 0), false, 'replaceMismatched must NEVER target protected chest at (0,72,0)');
  assert.equal(seenPlaceParams.cells.some((c) => c.pos.x === 1 && c.pos.z === 0), false, 'replaceMismatched must NEVER target protected crafting_table at (1,72,0)');

  // 4) exportRemainingDiff exports exact remaining cells + props without hand-copying
  const diff = await mgr.exportRemainingDiff('w_cabin', 'cabin_home', { body, snapshot: snap, yMin: origin.y + 4 });
  assert.ok(Array.isArray(diff.cells) && diff.cells.length > 0, 'exportRemainingDiff must export remaining roof cells with props');
  assert.ok(diff.cells.every((c) => c.pos.y >= origin.y + 4), 'yMin filter must be respected');
});

test('W3-2: place.js coverage-first executes 3 covered cells before retrying blocked first cell and does not wastefully re-path', async (t) => {
  const runner = new ScriptRunner({ wallMs: 5000, idleTimeoutMs: 3000, overrideDir: null });
  t.after(() => runner.close());

  const placedKeys = [];
  let moveCalls = 0;
  const cells = [
    { pos: { x: 10, y: 64, z: 0 }, block: 'oak_planks', item: 'oak_planks' }, // blocked first cell!
    { pos: { x: 11, y: 64, z: 0 }, block: 'oak_planks', item: 'oak_planks' }, // covered!
    { pos: { x: 12, y: 64, z: 0 }, block: 'oak_planks', item: 'oak_planks' }, // covered!
    { pos: { x: 13, y: 64, z: 0 }, block: 'oak_planks', item: 'oak_planks' }, // covered!
  ];
  const world = new Map();
  let botPos = { x: 0.5, y: 64, z: 0.5 };
  const res = await runner.run(
    {
      playbook: 'place',
      params: validatePlaybookParams('place', { mode: 'build', cells, autoApproach: true }),
    },
    (id, args) => {
      if (id === 'mc.observe' && args.what === 'state') {
        return { epoch: 1, dimension: 'overworld', pos: { ...botPos }, inventory: { oak_planks: 32 }, equipment: { hand: 'oak_planks' } };
      }
      if (id === 'mc.observe' && args.what === 'blocks') {
        return {
          blocks: (args.positions ?? []).map((p) => {
            const k = keyOf(p);
            return { pos: p, state: 'known', block: world.get(k) ?? 'air', properties: {} };
          }),
        };
      }
      if (id === 'mc.move') {
        moveCalls++;
        // First work move lands at a stance covering cells 11,12,13 (NOT cell 10 which is blocked)
        if (moveCalls === 1) {
          botPos = { x: 12.5, y: 64, z: 2.5 };
          return {
            status: 'ok',
            reached: true,
            pos: { ...botPos },
            coveredIds: ['11,64,0', '12,64,0', '13,64,0'],
            effects: 'confirmed',
          };
        }
        return { status: 'blocked', reached: false, reason: 'no_path', effects: 'confirmed', dispatch: 'notSent' };
      }
      if (id === 'mc.use') {
        const target = args.aim?.pos;
        const k = keyOf(target);
        if (k === '10,64,0') return { status: 'blocked', reason: 'out_of_reach', dispatch: 'notSent', effects: 'confirmed' };
        world.set(k, 'oak_planks');
        placedKeys.push(k);
        return { status: 'ok', placed: true, effects: 'confirmed', playerPos: { ...botPos } };
      }
      if (id === 'mc.equip') return { status: 'ok', equipped: true, effects: 'confirmed' };
      return { status: 'ok', effects: 'confirmed' };
    },
  );
  assert.deepEqual(
    placedKeys.sort(),
    ['11,64,0', '12,64,0', '13,64,0'],
    `coverage-first must immediately place all 3 covered cells from the reached stance, got placed=${JSON.stringify(placedKeys)}, res=${JSON.stringify(res.returned)}`,
  );
  assert.ok(moveCalls <= 3, `should not waste repeated move retries before completing covered cells (moveCalls=${moveCalls})`);
});
