import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  compileBlueprintSpec,
  normalizeRunScriptInvocation,
} from '../../dist/contracts/index.js';
import {
  BlueprintManager,
  DaemonCore,
  MissionSupervisor,
  buildStallFingerprint,
} from '../../dist/daemon/index.js';

function makeTempDir(t, prefix = 'gemini-ovo-bp-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function keyOf(p) {
  return `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
}

test('parametric templates compile cabin, 2-floor villa with stairs/windows, and warehouse with rotation', () => {
  const origin = { x: 10, y: 64, z: 20 };

  const cabin = compileBlueprintSpec({ template: 'cabin', origin, size: { x: 7, z: 7 }, roof: 'gable', style: 'oak_cobble' });
  assert.equal(cabin.kind, 'template');
  assert.equal(cabin.template, 'cabin');
  assert.ok(cabin.cells.length > 60);
  assert.ok(cabin.materials.cobblestone > 0);
  assert.ok(cabin.materials.oak_planks > 0);
  assert.ok(cabin.materials.glass_pane > 0);
  assert.ok(cabin.materials.oak_door === 1);
  assert.ok(cabin.materials.oak_stairs > 0);
  assert.equal(cabin.doorUpperCells.length, 1);

  const villa = compileBlueprintSpec({ template: 'villa', origin, size: { x: 11, z: 9 }, floors: 2, roof: 'gable', style: 'spruce_stone' });
  assert.ok(villa.bounds.max.y - villa.bounds.min.y >= 8);
  assert.ok(villa.materials.spruce_stairs > 0);
  assert.ok(villa.materials.spruce_door === 1);
  assert.ok(villa.scaffoldPlan.length > 0, '2-story villa should plan stepped temporary scaffolds');

  // Verify scaffold steps never collide with any blueprint cell or door upper cell.
  const occupied = new Set([
    ...villa.cells.map((c) => keyOf(c.pos)),
    ...villa.doorUpperCells.map((p) => keyOf(p)),
  ]);
  for (const step of villa.scaffoldPlan) {
    assert.equal(occupied.has(keyOf(step.pos)), false, `scaffold ${keyOf(step.pos)} collided with blueprint`);
  }

  // Rotation rotates coordinates and facing props consistently (south -> west).
  const cabinWest = compileBlueprintSpec({ template: 'cabin', origin, size: { x: 7, z: 7 }, facing: 'west', roof: 'flat' });
  const southDoor = cabin.cells.find((c) => c.block === 'oak_door');
  const westDoor = cabinWest.cells.find((c) => c.block === 'oak_door');
  assert.equal(southDoor.props.facing, 'north');
  assert.equal(westDoor.props.facing, 'east');
  assert.notEqual(keyOf(southDoor.pos), keyOf(westDoor.pos));

  const warehouse = compileBlueprintSpec({ template: 'warehouse', origin, size: { x: 9, z: 7 }, roof: 'flat' });
  assert.ok(warehouse.materials.chest >= 2, 'warehouse should include paired storage chests');
  assert.equal(warehouse.materials.oak_door, 2, 'warehouse >= 7 wide should have double doors');
});

test('palette + layers compiler merges stacked doors, strips passive props, rejects double slab, and sorts by support', () => {
  const compiled = compileBlueprintSpec({
    name: 'mini_shack',
    origin: { x: 0, y: 64, z: 0 },
    palette: {
      W: 'oak_planks',
      G: { block: 'glass_pane', props: { north: true, east: true, waterlogged: false } },
      D: { block: 'oak_door', props: { facing: 'north', hinge: 'left', open: false } },
      S: { block: 'oak_stairs', props: { facing: 'south', half: 'bottom', shape: 'outer_left' } },
      T: { block: 'wall_torch', props: { facing: 'south' } },
    },
    layers: [
      ['WWW', 'WWW', 'WWW'],
      ['WTW', 'W.W', 'WDG'],
      ['WWW', 'W.W', 'WDW'],
      ['SSS', 'SSS', 'SSS'],
    ],
  });

  // Stacked door cells on layer 1 & layer 2 merge into 1 lower door cell.
  const doors = compiled.cells.filter((c) => c.block === 'oak_door');
  assert.equal(doors.length, 1);
  assert.equal(doors[0].pos.y, 65);
  assert.deepEqual(doors[0].props, { facing: 'north' });
  assert.equal(compiled.doorUpperCells.length, 1);
  assert.deepEqual(compiled.doorUpperCells[0], { x: 1, y: 66, z: 2 });

  // Passive props stripped from glass_pane and stairs.
  const pane = compiled.cells.find((c) => c.block === 'glass_pane');
  assert.equal(pane.props, undefined);
  const stair = compiled.cells.find((c) => c.block === 'oak_stairs');
  assert.deepEqual(stair.props, { facing: 'south', half: 'bottom' });

  // Wall torch maps to torch inventory item and sorts after supporting wall blocks on the same Y layer.
  assert.equal(compiled.materials.torch, 1);
  const layer1 = compiled.cells.filter((c) => c.pos.y === 65);
  const torchIdx = layer1.findIndex((c) => c.block === 'wall_torch');
  const wallIndices = layer1.map((c, idx) => (c.block === 'oak_planks' ? idx : -1)).filter((i) => i >= 0);
  assert.ok(torchIdx > Math.max(...wallIndices), 'wall_torch must sort after structural walls on the same layer');

  // Height == 4 needs no exterior temporary scaffolds.
  assert.equal(compiled.scaffoldPlan.length, 0);

  // Double slab directly in blueprint is rejected clearly.
  assert.throws(() => compileBlueprintSpec({
    origin: { x: 0, y: 64, z: 0 },
    palette: { B: { block: 'oak_slab', props: { type: 'double' } } },
    layers: [['B']],
  }), /type="double"/);
});

test('place contract accepts blueprintId and clear-mode explicit cells with collect', () => {
  const bpInv = normalizeRunScriptInvocation({
    playbook: 'place',
    params: { blueprintId: 'bp_1', scaffold: true, scaffoldBlock: 'dirt', maxCells: 120 },
  });
  assert.equal(bpInv.playbook, 'place');
  assert.equal(bpInv.params.blueprintId, 'bp_1');
  assert.equal(bpInv.params.maxCells, 120);

  assert.throws(() => normalizeRunScriptInvocation({
    playbook: 'place',
    params: { blueprintId: 'bp_1', cells: [{ pos: { x: 0, y: 64, z: 0 }, block: 'oak_planks' }] },
  }), /exclusive/);

  const clearInv = normalizeRunScriptInvocation({
    playbook: 'place',
    params: { mode: 'clear', cells: [{ pos: { x: 1, y: 68, z: 1 } }], collect: true },
  });
  assert.equal(clearInv.params.mode, 'clear');
  assert.equal(clearInv.params.collect, true);

  // place({ blueprintId, mode: 'clear' }) must pass contract validation without box/origin/cells.
  const bpClearInv = normalizeRunScriptInvocation({
    playbook: 'place',
    params: { blueprintId: 'bp_1', mode: 'clear' },
  });
  assert.equal(bpClearInv.params.blueprintId, 'bp_1');
  assert.equal(bpClearInv.params.mode, 'clear');

  // Reserved prototype keys rejected.
  assert.throws(() => normalizeRunScriptInvocation({
    playbook: 'place',
    params: { blueprintId: '__proto__' },
  }), /non-reserved/);
  assert.throws(() => normalizeRunScriptInvocation({
    playbook: 'place',
    params: { blueprintId: 'constructor' },
  }), /non-reserved/);
});

test('BlueprintManager persists per worldKey, computes live BOM/missing, and drives scaffold -> build -> clear lifecycle', async (t) => {
  const dir = makeTempDir(t);
  const worldBlocks = new Map();
  const inv = { oak_planks: 40, dirt: 32 };
  const playerPos = { x: 0, y: 64, z: 0 };

  const makeBody = () => ({
    snapshot: () => ({ pos: { ...playerPos }, inventory: { ...inv } }),
    slotSnapshot: () => ({ items: Object.entries(inv).map(([name, count]) => ({ name, count })) }),
    authoritativeCount: (item) => inv[item] ?? 0,
    observeBlocks: ({ positions }) => ({
      blocks: positions.map((pos) => {
        const entry = worldBlocks.get(keyOf(pos));
        return entry
          ? { pos, state: 'known', block: entry.block, properties: entry.props ?? {} }
          : { pos, state: 'known', block: 'air', properties: {} };
      }),
    }),
  });

  // 5-block tall tower triggers temporary scaffolds for y = 68 (origin.y + 4).
  const mgr = new BlueprintManager({ baseDir: dir });
  const created = await mgr.create('world_alpha', {
    id: 'tower_1',
    origin: { x: 2, y: 64, z: 2 },
    palette: { W: 'oak_planks' },
    layers: [['WW', 'WW'], ['WW', 'WW'], ['WW', 'WW'], ['WW', 'WW'], ['WW', 'WW']],
  }, { body: makeBody(), snapshot: makeBody().snapshot() });

  assert.equal(created.id, 'tower_1');
  assert.equal(created.blueprint.totalBlocks, 20);
  assert.equal(created.blueprint.doneBlocks, 0);
  assert.deepEqual(created.blueprint.missingMaterials, {});
  assert.ok(created.scaffoldCellsPlanned > 0);

  // World isolation: another worldKey does not see tower_1.
  const otherList = await mgr.list('world_beta');
  assert.equal(otherList.count, 0);

  // Reloading from disk preserves blueprint state.
  const mgr2 = new BlueprintManager({ baseDir: dir });
  const listAlpha = await mgr2.list('world_alpha');
  assert.equal(listAlpha.count, 1);

  // Slice 1: builds lower 4 layers (16 blocks, stops before y=68 so scaffolds can go up next).
  const s1 = await mgr2.planNextSlice('world_alpha', {
    blueprintId: 'tower_1',
    body: makeBody(),
    snapshot: makeBody().snapshot(),
  });
  assert.equal(s1.phase, 'build');
  assert.equal(s1.sliceCells.length, 16);
  for (const c of s1.sliceCells) {
    worldBlocks.set(keyOf(c.pos), { block: c.block });
    inv[c.item]--;
  }
  await mgr2.syncAfterSlice('world_alpha', s1, { body: makeBody(), snapshot: makeBody().snapshot() });

  // Slice 2: before y=68 layer, schedules temporary stepped scaffolds using dirt.
  const s2 = await mgr2.planNextSlice('world_alpha', {
    blueprintId: 'tower_1',
    body: makeBody(),
    snapshot: makeBody().snapshot(),
  });
  assert.equal(s2.phase, 'scaffold_place');
  assert.equal(s2.scaffoldMaterial, 'dirt');
  assert.ok(s2.sliceCells.length > 0);
  for (const c of s2.sliceCells) {
    worldBlocks.set(keyOf(c.pos), { block: c.block });
    inv[c.item]--;
  }
  const afterSc = await mgr2.syncAfterSlice('world_alpha', s2, { body: makeBody(), snapshot: makeBody().snapshot() });
  assert.equal(afterSc.scaffoldsRemaining, s2.sliceCells.length);

  // Reload from disk again to verify activeScaffolds persisted across restarts.
  const mgr3 = new BlueprintManager({ baseDir: dir });
  const infoBeforeHigh = await mgr3.inspect('world_alpha', 'tower_1', { body: makeBody(), snapshot: makeBody().snapshot() });
  assert.equal(infoBeforeHigh.activeScaffoldsCount, s2.sliceCells.length);

  // Slice 3: builds high layer y=68 (remaining 4 blocks).
  const s3 = await mgr3.planNextSlice('world_alpha', {
    blueprintId: 'tower_1',
    body: makeBody(),
    snapshot: makeBody().snapshot(),
  });
  assert.equal(s3.phase, 'build');
  assert.equal(s3.sliceCells.length, 4);
  for (const c of s3.sliceCells) {
    worldBlocks.set(keyOf(c.pos), { block: c.block });
    inv[c.item]--;
  }
  await mgr3.syncAfterSlice('world_alpha', s3, { body: makeBody(), snapshot: makeBody().snapshot() });

  // Slice 4: all 20 structure blocks placed -> schedules top-down scaffold_clear with collect: true!
  const s4 = await mgr3.planNextSlice('world_alpha', {
    blueprintId: 'tower_1',
    body: makeBody(),
    snapshot: makeBody().snapshot(),
  });
  assert.equal(s4.phase, 'scaffold_clear');
  assert.equal(s4.params.mode, 'clear');
  assert.equal(s4.params.collect, true);
  // Top-down ordering check
  for (let i = 1; i < s4.sliceCells.length; i++) {
    assert.ok(s4.sliceCells[i - 1].pos.y >= s4.sliceCells[i].pos.y);
  }
  for (const c of s4.sliceCells) {
    worldBlocks.delete(keyOf(c.pos));
    inv.dirt++;
  }
  const afterClear = await mgr3.syncAfterSlice('world_alpha', s4, { body: makeBody(), snapshot: makeBody().snapshot() });
  assert.equal(afterClear.remainingBlocks, 0);
  assert.equal(afterClear.scaffoldsRemaining, 0);

  const s5 = await mgr3.planNextSlice('world_alpha', {
    blueprintId: 'tower_1',
    body: makeBody(),
    snapshot: makeBody().snapshot(),
  });
  assert.equal(s5.phase, 'done');
});

test('DaemonCore blueprint tool + MissionSupervisor run multi-slice build and isolate stall fingerprints', async (t) => {
  const dir = makeTempDir(t);
  const worldBlocks = new Map();
  const inv = { oak_planks: 30, dirt: 16 };
  const body = {
    epoch: 1,
    snapshot: () => ({ pos: { x: 0, y: 64, z: 0 }, inventory: { ...inv }, dimension: 'overworld', health: 20, food: 20 }),
    slotSnapshot: () => ({ items: Object.entries(inv).map(([name, count]) => ({ name, count })) }),
    authoritativeCount: (item) => inv[item] ?? 0,
    observeBlocks: ({ positions }) => ({
      blocks: positions.map((pos) => {
        const entry = worldBlocks.get(keyOf(pos));
        return entry
          ? { pos, state: 'known', block: entry.block, properties: entry.props ?? {} }
          : { pos, state: 'known', block: 'air', properties: {} };
      }),
    }),
  };

  // Stall fingerprint includes blueprintId so two blueprints never collide.
  const fpA = buildStallFingerprint({ playbook: 'place', params: { blueprintId: 'bp_a' }, snapshot: body.snapshot(), worldRev: 1 });
  const fpB = buildStallFingerprint({ playbook: 'place', params: { blueprintId: 'bp_b' }, snapshot: body.snapshot(), worldRev: 1 });
  assert.notEqual(fpA.targetKey, fpB.targetKey);

  // DaemonCore blueprint tool create/list/materials/delete round-trip via _dispatchCall.
  const core = new DaemonCore({ memoryDir: dir });
  t.after(() => core.close());
  const created = await core._dispatchCall('blueprint', {
    action: 'create',
    id: 'hut_1',
    origin: { x: 2, y: 64, z: 2 },
    palette: { W: 'oak_planks' },
    layers: [['WW', 'WW'], ['WW', 'WW'], ['WW', 'WW'], ['WW', 'WW'], ['WW', 'WW']],
  });
  assert.equal(created.id, 'hut_1');
  const mats = await core._dispatchCall('blueprint', { action: 'materials', id: 'hut_1' });
  assert.equal(mats.materialsTotal.oak_planks, 20);
  const listed = await core._dispatchCall('blueprint', { action: 'list' });
  assert.equal(listed.count, 1);

  // MissionSupervisor executes lower build -> scaffold_place -> high build -> scaffold_clear automatically in one call.
  const executedModes = [];
  const fakeRunner = {
    start(opts) {
      const p = opts.params;
      executedModes.push(`${p.mode}:${p.cells.length}`);
      if (p.mode === 'build') {
        for (const c of p.cells) {
          worldBlocks.set(keyOf(c.pos), { block: c.block });
          inv[c.item] = Math.max(0, (inv[c.item] ?? 0) - 1);
        }
        return {
          done: Promise.resolve({
            state: 'ok',
            effects: 'confirmed',
            api_calls: p.cells.length,
            stdout: '',
            stderr: '',
            returned: { status: 'ok', playbook: 'place', confirmed: p.cells.length, placed: p.cells.length, remaining: 0, effects: 'confirmed' },
            truncated: {},
          }),
        };
      }
      if (p.mode === 'clear') {
        for (const c of p.cells) {
          worldBlocks.delete(keyOf(c.pos));
          inv.dirt += 1;
        }
        return {
          done: Promise.resolve({
            state: 'ok',
            effects: 'confirmed',
            api_calls: p.cells.length,
            stdout: '',
            stderr: '',
            returned: { status: 'ok', playbook: 'place', mode: 'clear', cleared: p.cells.length, confirmed: p.cells.length, remaining: 0, effects: 'confirmed' },
            truncated: {},
          }),
        };
      }
      throw new Error(`Unexpected mode: ${p.mode}`);
    },
  };

  const supervisor = new MissionSupervisor({
    getRunner: () => fakeRunner,
    getBody: () => body,
    getBlueprintManager: () => core.blueprintManager,
    getWorldKey: () => core._activeWorldKey(),
  });

  const res = await supervisor.start({ playbook: 'place', params: { blueprintId: 'hut_1' } }, { dispatch: () => ({}) }).done;
  assert.equal(res.state, 'ok');
  assert.equal(res.returned.status, 'ok');
  assert.equal(res.returned.blueprintId, 'hut_1');
  assert.equal(res.returned.blueprintDone, 20);
  assert.equal(res.returned.blueprintRemaining, 0);
  assert.equal(res.returned.scaffoldsRemaining, 0);
  assert.equal(executedModes.length, 4, `Expected 4 phases (low build, scaffold, high build, clear), got ${executedModes.join(' -> ')}`);
  assert.ok(executedModes[3].startsWith('clear:'), `Final phase must clear scaffolds: ${executedModes.join(' -> ')}`);
  assert.equal(worldBlocks.size, 20, 'Only the 20 blueprint blocks should remain after scaffold cleanup');
  assert.equal(inv.dirt, 16, 'All temporary scaffold dirt blocks should be recovered to inventory');
});

test('blueprint review regressions: reserved IDs, concurrent writes, stair landing, strict scaffold match, and Rule 1/2 safety', async (t) => {
  const dir = makeTempDir(t);
  const mgr = new BlueprintManager({ baseDir: dir });

  // 1. Reserved prototype IDs & invalid scaffoldBlock are rejected cleanly.
  await assert.rejects(() => mgr.create('w1', {
    id: '__proto__',
    origin: { x: 0, y: 64, z: 0 },
    palette: { W: 'oak_planks' },
    layers: [['W']],
  }), /non-reserved/);
  await assert.rejects(() => mgr.inspect('w1', 'constructor'), /non-reserved/);
  await assert.rejects(() => mgr.create('w1', {
    id: 'bad_scaf',
    origin: { x: 0, y: 64, z: 0 },
    scaffoldBlock: 'NOT VALID BLOCK!!',
    palette: { W: 'oak_planks' },
    layers: [['W']],
  }));

  // 2. Concurrent creates on the same worldKey serialize without lost updates or tmp-file collisions.
  await Promise.all([1, 2, 3, 4, 5].map((i) => mgr.create('w_conc', {
    id: `conc_${i}`,
    origin: { x: i * 4, y: 64, z: 0 },
    palette: { W: 'oak_planks' },
    layers: [['W']],
  })));
  const reloaded = new BlueprintManager({ baseDir: dir });
  assert.equal((await reloaded.list('w_conc')).count, 5);

  // 3. 2-story villa interior staircase has 3 intact steps (y=65,66,67) landing flush on floor 2 (y=68) with no self-deleted top step.
  const villa = compileBlueprintSpec({ template: 'villa', origin: { x: 0, y: 64, z: 0 }, size: { x: 11, z: 9 }, floors: 2, roof: 'gable' });
  const stairMap = new Map(villa.cells.map((c) => [keyOf(c.pos), c.block]));
  assert.equal(stairMap.get('2,65,1'), 'oak_stairs');
  assert.equal(stairMap.get('3,66,1'), 'oak_stairs');
  assert.equal(stairMap.get('4,67,1'), 'oak_stairs');
  assert.equal(stairMap.get('5,68,1'), 'oak_planks', 'floor 2 landing next to top stair must remain solid');

  // 4. syncAfterSlice only records blocks matching the placed scaffold material (never pre-existing stone terrain).
  const worldBlocks = new Map();
  const inv = { oak_planks: 30, dirt: 16 };
  const makeBody = () => ({
    epoch: 1,
    snapshot: () => ({ pos: { x: 0, y: 64, z: 0 }, inventory: { ...inv }, dimension: 'overworld', health: 20, food: 20 }),
    slotSnapshot: () => ({ items: Object.entries(inv).map(([name, count]) => ({ name, count })) }),
    authoritativeCount: (item) => inv[item] ?? 0,
    observeBlocks: ({ positions }) => ({
      blocks: positions.map((pos) => {
        const entry = worldBlocks.get(keyOf(pos));
        return entry
          ? { pos, state: 'known', block: entry.block, properties: entry.props ?? {} }
          : { pos, state: 'known', block: 'air', properties: {} };
      }),
    }),
  });
  await mgr.create('w_match', {
    id: 'm1',
    origin: { x: 2, y: 64, z: 2 },
    palette: { W: 'oak_planks' },
    layers: [['WW', 'WW'], ['WW', 'WW'], ['WW', 'WW'], ['WW', 'WW'], ['WW', 'WW']],
  });
  const fakeScafSlice = {
    phase: 'scaffold_place',
    blueprintId: 'm1',
    scaffoldMaterial: 'dirt',
    sliceCells: [
      { pos: { x: 2, y: 64, z: 1 }, block: 'dirt' },
      { pos: { x: 3, y: 64, z: 1 }, block: 'dirt' },
    ],
    doneBlocks: 16,
    totalBlocks: 20,
    remainingBlocks: 4,
    scaffoldsRemaining: 0,
    missingMaterials: {},
  };
  worldBlocks.set('2,64,1', { block: 'stone' }); // pre-existing natural stone -> must NOT be recorded as dirt scaffold
  worldBlocks.set('3,64,1', { block: 'dirt' });  // actual placed dirt scaffold -> MUST be recorded
  const synced = await mgr.syncAfterSlice('w_match', fakeScafSlice, { body: makeBody(), snapshot: makeBody().snapshot() });
  assert.equal(synced.scaffoldsRemaining, 1, 'pre-existing stone must not be recorded into activeScaffolds');

  // 5. MissionSupervisor never swallows unknown effects in returned payload during blueprint slicing.
  const unknownRunner = {
    start() {
      return {
        done: Promise.resolve({
          state: 'ok',
          effects: 'confirmed',
          api_calls: 1,
          stdout: '',
          stderr: '',
          returned: { status: 'ok', playbook: 'place', confirmed: 1, remaining: 0, effects: 'unknown' },
          truncated: {},
        }),
      };
    },
  };
  const supUnknown = new MissionSupervisor({
    getRunner: () => unknownRunner,
    getBody: () => makeBody(),
    getBlueprintManager: () => mgr,
    getWorldKey: () => 'w_match',
  });
  const unkRes = await supUnknown.start({ playbook: 'place', params: { blueprintId: 'm1' } }, { dispatch: () => ({}) }).done;
  assert.equal(unkRes.effects, 'unknown', 'Rule 2 unknown returned.effects must never be swallowed as checkpoint/ok');
});
