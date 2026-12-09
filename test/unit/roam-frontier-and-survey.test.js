import assert from 'node:assert/strict';
import test from 'node:test';
import { ScriptRunner } from '../../dist/runner/index.js';

function makeFlatBox(min, max, ySurface = 64) {
  const palette = ['air', 'stone'];
  const rle = [];
  let curVal = null, curLen = 0;
  for (let y = min.y; y <= max.y; y++) {
    for (let z = min.z; z <= max.z; z++) {
      for (let x = min.x; x <= max.x; x++) {
        const idx = y < ySurface ? 1 : 0;
        if (idx === curVal) curLen++;
        else {
          if (curVal !== null) rle.push([curVal, curLen]);
          curVal = idx;
          curLen = 1;
        }
      }
    }
  }
  if (curVal !== null) rle.push([curVal, curLen]);
  return { min, max, palette, rle };
}

test('Batch 3.1: survey(animals, roam: true) moves safely across sectors via probeTerrainWaypoint and stops on hit', async (t) => {
  const runner = new ScriptRunner({ wallMs: 5000 });
  t.after(() => runner.close());
  let pos = { x: 0.5, y: 64, z: 0.5 };
  const moves = [];
  const resRun = await runner.run({ playbook: 'survey', params: { kind: 'animals', radius: 32, roam: true, maxHops: 2 } }, (id, args) => {
    if (id === 'mc.observe') {
      if (args.what === 'state') return { pos, dimension: 'overworld', yaw: 0, inventory: {}, equipment: {} };
      if (args.what === 'box') return makeFlatBox(args.min, args.max, 64);
    }
    if (id === 'mc.move') {
      moves.push(args);
      assert.equal(args.route, 'safe');
      assert.equal(args.maxBreak, 0);
      assert.equal(args.maxPlace, 0);
      assert.ok(args.to, 'probeTerrainWaypoint snapped point must use mc.move({ to })');
      pos = { ...args.to };
      return { reached: true, pos, effects: 'confirmed' };
    }
    if (id === 'mc.find') {
      if (Math.hypot(pos.x, pos.z) < 10) return [];
      return [{ id: 77, name: 'sheep', pos: { x: pos.x + 3, y: 64, z: pos.z } }];
    }
    return {};
  });
  const out = resRun.returned;
  assert.equal(resRun.state, 'ok', JSON.stringify(resRun.error));
  assert.equal(moves.length, 1);
  assert.equal(out.count, 1);
  assert.equal(out.roamed?.hops, 1);
  assert.equal(out.roamed?.stopReason, 'found');
});

test('Batch 3.2: survey drops, roam:false, inspect:true, and distant fixed origin never move', async (t) => {
  const runner = new ScriptRunner({ wallMs: 5000 });
  t.after(() => runner.close());
  for (const params of [
    { kind: 'drops', roam: true },
    { kind: 'animals', roam: false },
    { kind: 'chests', roam: true, inspect: true },
    { kind: 'ores', roam: true, origin: { x: 40, y: 64, z: 40 } },
  ]) {
    let moveCount = 0;
    const run = await runner.run({ playbook: 'survey', params }, (id) => {
      if (id === 'mc.observe') return { pos: { x: 0.5, y: 64, z: 0.5 }, dimension: 'overworld', inventory: {}, equipment: {} };
      if (id === 'mc.move') { moveCount++; return { reached: true }; }
      if (id === 'mc.find') return [];
      return {};
    });
    assert.equal(run.state, 'ok', JSON.stringify(run.error));
    assert.equal(moveCount, 0, `must not move for ${JSON.stringify(params)}`);
  }
});

test('Batch 3.3: gather with roam:true and route:safe hops sectors on depletion and persists visitedSectors', async (t) => {
  const runner = new ScriptRunner({ wallMs: 5000 });
  t.after(() => runner.close());
  let pos = { x: 0.5, y: -54, z: 0.5 };
  let stoneCount = 0;
  const moves = [];
  const run = await runner.run({
    playbook: 'gather',
    params: { item: 'cobblestone', net_gain: 1, radius: 32, route: 'safe', roam: true, maxHops: 2 },
  }, (id, args) => {
    if (id === 'mc.observe') {
      if (args.what === 'state') {
        return {
          pos, dimension: 'nether', yaw: 0, health: 20, food: 20, emptySlots: 10,
          inventory: { iron_pickaxe: 1, ...(stoneCount ? { cobblestone: stoneCount } : {}) },
          equipment: { hand: 'iron_pickaxe' },
        };
      }
      if (args.what === 'box') return makeFlatBox(args.min, args.max, -54);
      if (args.what === 'window') return { playerSlots: [{ slot: 36, name: 'iron_pickaxe', count: 1 }] };
    }
    if (id === 'mc.move') {
      moves.push(args);
      assert.equal(args.route, 'safe');
      assert.equal(args.maxBreak, 0);
      assert.equal(args.maxPlace, 0);
      pos = args.to ? { ...args.to } : pos;
      const coveredIds = args.work?.targets?.map((p) => `${p.x},${p.y},${p.z}`);
      return { reached: true, pos, effects: 'confirmed', ...(coveredIds && { coveredIds }) };
    }
    if (id === 'mc.find') {
      if (Math.hypot(pos.x, pos.z) < 10) return [];
      return [{ block: 'stone', pos: { x: Math.floor(pos.x) + 1, y: -55, z: Math.floor(pos.z) }, distance: 1.5, exposure: 'open_air' }];
    }
    if (id === 'mc.dig') {
      stoneCount = 1;
      return { status: 'ok', broken: true, dug: true, obtained: 1, effects: 'confirmed', playerPos: pos };
    }
    return {};
  });
  assert.equal(run.state, 'ok', JSON.stringify(run.error));
  assert.equal(run.returned?.status, 'ok', JSON.stringify(run.returned));
  assert.equal(moves.filter((m) => Boolean(m.to)).length, 1);
  assert.ok(Array.isArray(run.returned?.bookState?.roamState?.visitedSectors));
  assert.ok(run.returned.bookState.roamState.visitedSectors.length >= 2);
});
