import test from 'node:test';
import assert from 'node:assert/strict';
import { blockProperties, hasSturdySupport, key, TerrainView } from '../../dist/body/navigation/terrain.js';
import {
  raycastFirstHit,
  intersectRayBox,
  hasExposedSurface,
  WorldGeometry,
} from '../../dist/body/navigation/work-geometry.js';
import {
  compilePlacementSpec,
  isPlaceableBlockItem,
  resolveItemToPlacementBlocks,
  validatePropsAgainstDefs,
} from '../../dist/body/world/placement-spec.js';

const p = (x, y = 64, z = 0) => ({ x, y, z });

function createTerrainFixture(floorY = 63) {
  const voxels = new Map();
  const source = {
    blockAt(pos) {
      const k = key({ x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) });
      if (voxels.has(k)) return voxels.get(k);
      return Math.floor(pos.y) <= floorY ? { name: 'stone' } : { name: 'air' };
    },
    rawBlock(pos) {
      return this.blockAt(pos);
    },
  };
  const terrain = new TerrainView(source);
  return {
    terrain,
    setBlock(pos, block) {
      if (block === null) voxels.set(key(pos), null);
      else if (typeof block === 'string') voxels.set(key(pos), { name: block });
      else voxels.set(key(pos), block);
    },
  };
}

function decodeStateId(terrain, name, stateId) {
  const def = terrain.data.blocksByName[name];
  return blockProperties(def, stateId);
}

test('compilePlacementSpec compiles full, pillar, torch, and slab placements with exact support and stateId rules', () => {
  const { terrain: t } = createTerrainFixture();
  const target = p(2, 65, 2);

  // Full & Pillar
  const stoneSpec = compilePlacementSpec(t, { pos: target, block: 'stone' });
  assert.equal(stoneSpec.kind, 'full');
  assert.equal(stoneSpec.isMultiCell, false);
  assert.equal(stoneSpec.isFullBlock, true);
  assert.equal(stoneSpec.expectedItem, 'stone');
  assert.equal(stoneSpec.footprint.length, 1);
  assert.equal(stoneSpec.allowSupport(target, p(2, 64, 2)), true);

  const pillarSpec = compilePlacementSpec(t, { pos: target, block: 'oak_log', props: { axis: 'x' } });
  assert.equal(pillarSpec.kind, 'pillar');
  assert.deepEqual(pillarSpec.supportFaces, ['west', 'east']);
  assert.equal(pillarSpec.allowSupport(target, p(1, 65, 2)), true);
  assert.equal(pillarSpec.allowSupport(target, p(2, 64, 2)), false);
  assert.throws(() => compilePlacementSpec(t, { pos: target, block: 'stone', props: { axis: 'y' } }), { code: 'BAD_ARGUMENT' });
  assert.throws(() => compilePlacementSpec(t, { pos: target, block: 'oak_log', props: { facing: 'east' } }), { code: 'BAD_ARGUMENT' });

  // Torch & Wall Torch
  const torchSpec = compilePlacementSpec(t, { pos: target, block: 'soul_torch' });
  assert.equal(torchSpec.kind, 'torch');
  assert.deepEqual(torchSpec.footprint[0].expectedStates, ['soul_torch', 'soul_wall_torch']);
  assert.equal(torchSpec.expectedItem, 'soul_torch');
  assert.equal(torchSpec.allowSupport(target, p(2, 64, 2)), true);
  assert.equal(torchSpec.allowSupport(target, p(1, 65, 2)), true);
  assert.equal(torchSpec.allowSupport(target, p(2, 66, 2)), false);

  const wallTorchSpec = compilePlacementSpec(t, { pos: target, block: 'torch', props: { facing: 'east' } });
  assert.deepEqual(wallTorchSpec.footprint[0].expectedStates, ['wall_torch']);
  assert.deepEqual(wallTorchSpec.footprint[0].expectedProps, { facing: 'east' });
  assert.equal(wallTorchSpec.expectedItem, 'torch');
  assert.equal(wallTorchSpec.allowSupport(target, p(1, 65, 2)), true);
  assert.equal(wallTorchSpec.allowSupport(target, p(2, 64, 2)), false);

  // Slabs: bottom / top / double
  const bottomSlab = compilePlacementSpec(t, { pos: target, block: 'oak_slab', props: { type: 'bottom' } });
  assert.equal(bottomSlab.kind, 'slab');
  assert.equal(bottomSlab.clickHeight, 0.25);
  assert.equal(bottomSlab.isFullBlock, false);
  assert.equal(bottomSlab.allowSupport(target, p(2, 64, 2)), true);
  assert.equal(bottomSlab.allowSupport(target, p(2, 66, 2)), false);
  assert.ok(bottomSlab.footprint[0].allowedStateIds.every(id => decodeStateId(t, 'oak_slab', id).type === 'bottom'));

  const topSlab = compilePlacementSpec(t, { pos: target, block: 'stone_slab', props: { type: 'top' } });
  assert.equal(topSlab.clickHeight, 0.75);
  assert.equal(topSlab.allowSupport(target, p(2, 66, 2)), true);
  assert.equal(topSlab.allowSupport(target, p(2, 64, 2)), false);

  assert.throws(
    () => compilePlacementSpec(t, { pos: target, block: 'oak_slab', props: { type: 'double' } }),
    (err) => err.code === 'BAD_ARGUMENT' && /bottom.*top|two steps/i.test(err.message),
  );
});

test('compilePlacementSpec handles stairs yaw/clickHeight and only validates stair shape when explicitly requested and realizable', () => {
  const { terrain: t, setBlock } = createTerrainFixture();
  const target = p(3, 64, 3);

  const basic = compilePlacementSpec(t, { pos: target, block: 'oak_stairs', props: { facing: 'east', half: 'top' } });
  assert.equal(basic.kind, 'stairs');
  assert.equal(basic.clickHeight, 0.75);
  assert.equal(basic.yawHint, -Math.PI / 2);
  assert.equal(basic.allowSupport(target, p(3, 65, 3)), true);
  assert.equal(basic.allowSupport(target, p(3, 63, 3)), false);
  assert.equal(Object.hasOwn(basic.footprint[0].expectedProps, 'shape'), false);
  const shapesInAllowed = new Set(basic.footprint[0].allowedStateIds.map(id => decodeStateId(t, 'oak_stairs', id).shape));
  assert.equal(shapesInAllowed.size, 5);

  // Straight is realizable in open air; outer_left is NOT realizable without neighbor stairs.
  const straight = compilePlacementSpec(t, { pos: target, block: 'oak_stairs', props: { facing: 'north', half: 'bottom', shape: 'straight' } });
  assert.equal(straight.footprint[0].expectedProps.shape, 'straight');
  assert.throws(
    () => compilePlacementSpec(t, { pos: target, block: 'oak_stairs', props: { facing: 'north', half: 'bottom', shape: 'outer_left' } }),
    { code: 'BAD_ARGUMENT' },
  );

  // Place a west-facing bottom stair directly north of target -> outer_left becomes physically realizable.
  setBlock(p(3, 64, 2), { name: 'oak_stairs', properties: { facing: 'west', half: 'bottom' } });
  const outerLeft = compilePlacementSpec(t, { pos: target, block: 'oak_stairs', props: { facing: 'north', half: 'bottom', shape: 'outer_left' } });
  assert.equal(outerLeft.footprint[0].expectedProps.shape, 'outer_left');
  assert.ok(outerLeft.footprint[0].allowedStateIds.every(id => decodeStateId(t, 'oak_stairs', id).shape === 'outer_left'));
});

test('compilePlacementSpec compiles panes, fences, iron_bars, single chest, barrel, and trapdoor', () => {
  const { terrain: t } = createTerrainFixture();
  const target = p(2, 64, 2);

  // Unconnected pane/fence/iron_bars do NOT error and do not lock connection booleans unless specified.
  for (const [block, kind] of [['glass_pane', 'pane'], ['oak_fence', 'fence'], ['iron_bars', 'iron_bars']]) {
    const isolated = compilePlacementSpec(t, { pos: target, block });
    assert.equal(isolated.kind, kind);
    assert.equal(isolated.isFullBlock, false);
    assert.ok(isolated.collisionBoxes.length >= 1);
    assert.deepEqual(isolated.footprint[0].expectedProps, {});

    const explicitConn = compilePlacementSpec(t, { pos: target, block, props: { north: true, east: false } });
    assert.deepEqual(explicitConn.footprint[0].expectedProps, { north: true, east: false });
    assert.ok(explicitConn.footprint[0].allowedStateIds.every(id => {
      const props = decodeStateId(t, block, id);
      return props.north === true && props.east === false;
    }));
  }

  // Chest: non-full collision, facing yaw opposite, supports single/left/right and auto-merge when type omitted
  const chestSpec = compilePlacementSpec(t, { pos: target, block: 'chest', props: { facing: 'south' } });
  assert.equal(chestSpec.kind, 'chest');
  assert.equal(chestSpec.isFullBlock, false);
  assert.deepEqual(chestSpec.collisionBoxes, [[0.0625, 0, 0.0625, 0.9375, 0.875, 0.9375]]);
  assert.deepEqual(chestSpec.footprint[0].expectedProps, { facing: 'south' });
  assert.equal(chestSpec.yawHint, 0);
  const singleChest = compilePlacementSpec(t, { pos: target, block: 'chest', props: { type: 'single' } });
  assert.equal(singleChest.footprint[0].expectedProps.type, 'single');
  assert.equal(singleChest.requireSneakIfAdjacentChest, true);
  const leftChest = compilePlacementSpec(t, { pos: target, block: 'chest', props: { type: 'left' } });
  assert.equal(leftChest.footprint[0].expectedProps.type, 'left');
  assert.throws(() => compilePlacementSpec(t, { pos: target, block: 'chest', props: { type: 'bogus' } }), { code: 'BAD_ARGUMENT' });

  // Barrel: 6-way facing + open (looking down places facing=up, looking up places facing=down)
  const barrelUp = compilePlacementSpec(t, { pos: target, block: 'barrel', props: { facing: 'up', open: false } });
  assert.equal(barrelUp.kind, 'barrel');
  assert.equal(barrelUp.isFullBlock, true);
  assert.equal(barrelUp.pitchHint, -Math.PI / 2);
  assert.deepEqual(barrelUp.footprint[0].expectedProps, { facing: 'up', open: false });

  const barrelDown = compilePlacementSpec(t, { pos: target, block: 'barrel', props: { facing: 'down', open: false } });
  assert.equal(barrelDown.pitchHint, Math.PI / 2);

  const barrelNorth = compilePlacementSpec(t, { pos: target, block: 'barrel', props: { facing: 'north' } });
  assert.equal(barrelNorth.pitchHint, 0);
  assert.equal(barrelNorth.yawHint, Math.PI);

  // Trapdoor: half + facing + open
  const trapSpec = compilePlacementSpec(t, { pos: target, block: 'oak_trapdoor', props: { half: 'top', facing: 'west', open: true } });
  assert.equal(trapSpec.kind, 'trapdoor');
  assert.equal(trapSpec.clickHeight, 0.75);
  assert.equal(trapSpec.yawHint, -Math.PI / 2);
  assert.deepEqual(trapSpec.footprint[0].expectedProps, { half: 'top', facing: 'west', open: true });
  assert.equal(trapSpec.allowSupport(target, p(2, 65, 2)), true);
  assert.equal(trapSpec.allowSupport(target, p(3, 64, 2)), true); // east wall supports west-facing trapdoor
  assert.equal(trapSpec.allowSupport(target, p(2, 63, 2)), false);
});

test('compilePlacementSpec builds two-cell footprints for doors (lower anchor) and beds (foot anchor)', () => {
  const { terrain: t } = createTerrainFixture();
  const anchor = p(4, 64, 4);

  // Door: [anchor(lower), upper(y+1)]
  const door = compilePlacementSpec(t, { pos: anchor, block: 'oak_door', props: { facing: 'east', open: false } });
  assert.equal(door.kind, 'door');
  assert.equal(door.isMultiCell, true);
  assert.equal(door.expectedItem, 'oak_door');
  assert.equal(door.yawHint, -Math.PI / 2);
  assert.equal(door.footprint.length, 2);
  assert.deepEqual(door.footprint[0].pos, anchor);
  assert.deepEqual(door.footprint[0].expectedProps, { facing: 'east', open: false, half: 'lower' });
  assert.deepEqual(door.footprint[1].pos, p(4, 65, 4));
  assert.deepEqual(door.footprint[1].expectedProps, { facing: 'east', open: false, half: 'upper' });
  assert.ok(door.footprint[0].allowedStateIds.every(id => decodeStateId(t, 'oak_door', id).half === 'lower'));
  assert.ok(door.footprint[1].allowedStateIds.every(id => decodeStateId(t, 'oak_door', id).half === 'upper'));
  assert.equal(door.allowSupport(anchor, p(4, 63, 4)), true);
  assert.equal(door.allowSupport(anchor, p(5, 64, 4)), false);
  assert.throws(() => compilePlacementSpec(t, { pos: anchor, block: 'oak_door', props: { half: 'upper' } }), { code: 'BAD_ARGUMENT' });

  // Bed: [foot(anchor), head(offset by facing)]
  for (const [facing, expectedHead] of [
    ['north', p(4, 64, 3)],
    ['south', p(4, 64, 5)],
    ['east', p(5, 64, 4)],
    ['west', p(3, 64, 4)],
  ]) {
    const bed = compilePlacementSpec(t, { pos: anchor, block: 'red_bed', props: { facing } });
    assert.equal(bed.kind, 'bed');
    assert.equal(bed.isMultiCell, true);
    assert.equal(bed.expectedItem, 'red_bed');
    assert.equal(bed.footprint.length, 2);
    assert.deepEqual(bed.footprint[0].pos, anchor);
    assert.deepEqual(bed.footprint[0].expectedProps, { facing, part: 'foot' });
    assert.deepEqual(bed.footprint[1].pos, expectedHead);
    assert.deepEqual(bed.footprint[1].expectedProps, { facing, part: 'head' });
    assert.equal(bed.allowSupport(anchor, p(4, 63, 4)), true);
    assert.equal(bed.allowSupport(anchor, expectedHead), false);
    assert.equal(bed.allowSupport(anchor, p(4, 65, 4)), false);
  }
  assert.throws(() => compilePlacementSpec(t, { pos: anchor, block: 'red_bed', props: { part: 'head' } }), { code: 'BAD_ARGUMENT' });
});

test('M1-A: compilePlacementSpec supports all torch/wall_torch variants with empty collisionBoxes and WorldGeometry allows feet/head torch placement', () => {
  const { terrain: t } = createTerrainFixture(63);
  const target = p(0, 64, 0);

  for (const [block, expectedItem, expectedStates] of [
    ['torch', 'torch', ['torch', 'wall_torch']],
    ['wall_torch', 'torch', ['wall_torch']],
    ['soul_torch', 'soul_torch', ['soul_torch', 'soul_wall_torch']],
    ['soul_wall_torch', 'soul_torch', ['soul_wall_torch']],
    ['redstone_torch', 'redstone_torch', ['redstone_torch', 'redstone_wall_torch']],
    ['redstone_wall_torch', 'redstone_torch', ['redstone_wall_torch']],
  ]) {
    const spec = compilePlacementSpec(t, { pos: target, block });
    assert.equal(spec.kind, 'torch', block);
    assert.equal(spec.expectedItem, expectedItem, block);
    assert.equal(spec.isFullBlock, false, block);
    assert.deepEqual(spec.collisionBoxes, [], block);
    assert.deepEqual(spec.footprint[0].expectedStates, expectedStates, block);
    assert.ok(spec.footprint[0].allowedStateIds.length >= 1, block);
    if (block.includes('wall_torch')) {
      assert.equal(spec.allowSupport(target, p(0, 63, 0)), false, `${block} rejects floor`);
      assert.equal(spec.allowSupport(target, p(-1, 64, 0)), true, `${block} allows wall`);
    } else {
      assert.equal(spec.allowSupport(target, p(0, 63, 0)), true, `${block} allows floor`);
      assert.equal(spec.allowSupport(target, p(-1, 64, 0)), true, `${block} allows wall`);
    }
  }

  // Known-empty collisionBoxes allow placing torch at bot feet (0,64,0) and head (0,65,0)
  const { terrain: room, setBlock } = createTerrainFixture(63);
  setBlock(p(1, 65, 0), 'stone');
  const geom = new WorldGeometry(room);
  const pose = { feet: { x: 0.5, y: 64, z: 0.5 }, width: 0.6, height: 1.8, eyeHeight: 1.62 };
  const feetSpec = compilePlacementSpec(room, { pos: p(0, 64, 0), block: 'torch' });
  const headSpec = compilePlacementSpec(room, { pos: p(0, 65, 0), block: 'wall_torch' });
  assert.ok(geom.ready('place', pose, p(0, 64, 0), { placementSpec: feetSpec }), 'torch at feet should not overlap hitbox');
  assert.ok(geom.ready('place', pose, p(0, 65, 0), { placementSpec: headSpec }), 'wall_torch at head should not overlap hitbox');
  assert.ok(
    geom.ready('place', pose, p(0, 64, 0), { collisionBoxes: [], isFullBlock: false }),
    'explicit empty collisionBoxes: [] should not fall back to full block'
  );
  // Solid full block at feet MUST still be rejected as overlapping hitbox when jump is false
  const stoneSpec = compilePlacementSpec(room, { pos: p(0, 64, 0), block: 'stone' });
  assert.equal(geom.ready('place', pose, p(0, 64, 0), { placementSpec: stoneSpec, jump: false }), null);
});

test('M1-A: TerrainView.classify populates isReplaceable and hasSturdySupport enforces MC 1.20.1 face rules', () => {
  const { terrain: t } = createTerrainFixture(63);
  for (const rep of [
    'air', 'cave_air', 'void_air', 'grass', 'tall_grass', 'fern', 'large_fern',
    'dead_bush', 'seagrass', 'tall_seagrass', 'kelp', 'kelp_plant', 'vine',
    'glow_lichen', 'water', 'flowing_water', 'fire', 'soul_fire',
  ]) {
    assert.equal(t.describe(rep).isReplaceable, true, `${rep} should be replaceable`);
  }
  assert.equal(t.describe({ name: 'snow', properties: { layers: 1 } }).isReplaceable, true);
  assert.equal(t.describe({ name: 'snow', properties: { layers: 2 } }).isReplaceable, false);
  for (const nonRep of ['stone', 'poppy', 'dandelion', 'torch', 'chest', 'oak_slab']) {
    assert.equal(t.describe(nonRep).isReplaceable, false, `${nonRep} should not be replaceable`);
  }

  const up = { x: 0, y: 1, z: 0 };
  const east = { x: 1, y: 0, z: 0 };
  const down = { x: 0, y: -1, z: 0 };
  for (const good of ['stone', 'cobblestone', 'oak_planks', 'crafting_table', 'furnace', 'snow_block']) {
    assert.equal(hasSturdySupport(t.describe(good), up), true, `${good} top sturdy`);
    assert.equal(hasSturdySupport(t.describe(good), east), true, `${good} side sturdy`);
  }
  for (const bad of [
    'air', 'water', 'lava', 'glass', 'white_stained_glass', 'oak_leaves', 'ice', 'packed_ice',
    'white_carpet', 'moss_carpet', 'snow', 'torch', 'wall_torch', 'oak_fence', 'cobblestone_wall', 'chest',
  ]) {
    assert.equal(hasSturdySupport(t.describe(bad), up), false, `${bad} top not sturdy`);
    assert.equal(hasSturdySupport(t.describe(bad), east), false, `${bad} side not sturdy`);
  }
  const bottomSlab = t.describe({ name: 'oak_slab', properties: { type: 'bottom' } });
  const topSlab = t.describe({ name: 'oak_slab', properties: { type: 'top' } });
  assert.equal(hasSturdySupport(bottomSlab, up), false);
  assert.equal(hasSturdySupport(bottomSlab, east), false);
  assert.equal(hasSturdySupport(topSlab, up), true);
  assert.equal(hasSturdySupport(topSlab, east), false);
  assert.equal(hasSturdySupport(topSlab, down), false);

  const bottomStair = t.describe({ name: 'oak_stairs', properties: { facing: 'north', half: 'bottom', shape: 'straight' } });
  const topStair = t.describe({ name: 'oak_stairs', properties: { facing: 'north', half: 'top', shape: 'straight' } });
  assert.equal(hasSturdySupport(bottomStair, up), false);
  assert.equal(hasSturdySupport(topStair, up), true);
  assert.equal(hasSturdySupport(topStair, east), false);
});

test('P1-11: compilePlacementSpec supports farmland/soul_sand crop planting with empty collisionBoxes and strict down support', () => {
  const { terrain: t, setBlock } = createTerrainFixture(63);
  const target = p(2, 64, 2);
  setBlock(p(2, 63, 2), 'farmland');
  setBlock(p(1, 64, 2), 'farmland');
  setBlock(p(3, 63, 2), 'stone');
  setBlock(p(4, 63, 2), 'soul_sand');

  for (const [block, expectedItem] of [
    ['wheat', 'wheat_seeds'],
    ['carrots', 'carrot'],
    ['potatoes', 'potato'],
    ['beetroots', 'beetroot_seeds'],
  ]) {
    const spec = compilePlacementSpec(t, { pos: target, block });
    assert.equal(spec.kind, 'crop', block);
    assert.equal(spec.expectedItem, expectedItem, block);
    assert.equal(spec.isFullBlock, false, block);
    assert.deepEqual(spec.collisionBoxes, [], block);
    assert.deepEqual(spec.supportFaces, ['down'], block);
    assert.ok(spec.footprint[0].allowedStateIds.length >= 4, block);
    assert.equal(spec.allowSupport(target, p(2, 63, 2)), true, `${block} allows farmland top face`);
    assert.equal(spec.allowSupport(target, p(1, 64, 2)), false, `${block} rejects side farmland face`);
    assert.equal(spec.allowSupport(p(3, 64, 2), p(3, 63, 2)), false, `${block} rejects stone support`);
    assert.equal(spec.allowSupport(p(4, 64, 2), p(4, 63, 2)), false, `${block} rejects soul_sand support`);
  }

  const wartSpec = compilePlacementSpec(t, { pos: p(4, 64, 2), block: 'nether_wart' });
  assert.equal(wartSpec.kind, 'crop');
  assert.equal(wartSpec.expectedItem, 'nether_wart');
  assert.equal(wartSpec.isFullBlock, false);
  assert.deepEqual(wartSpec.collisionBoxes, []);
  assert.equal(wartSpec.allowSupport(p(4, 64, 2), p(4, 63, 2)), true);
  assert.equal(wartSpec.allowSupport(target, p(2, 63, 2)), false);

  assert.throws(() => compilePlacementSpec(t, { pos: target, block: 'wheat', props: { age: 8 } }), { code: 'BAD_ARGUMENT' });
  assert.throws(() => compilePlacementSpec(t, { pos: target, block: 'beetroots', props: { age: 4 } }), { code: 'BAD_ARGUMENT' });

  const geom = new WorldGeometry(t);
  const pose = { feet: { x: 2.5, y: 64, z: 2.5 }, width: 0.6, height: 1.8, eyeHeight: 1.62 };
  const wheatSpec = compilePlacementSpec(t, { pos: target, block: 'wheat' });
  const hit = geom.ready('place', pose, target, { placementSpec: wheatSpec });
  assert.ok(hit, 'WorldGeometry should find valid top-face hit on 0.9375-height farmland');
  assert.deepEqual(hit.support, p(2, 63, 2));
  assert.deepEqual(hit.normal, { x: 0, y: 1, z: 0 });
});

test('W2A-3: validatePropsAgainstDefs, item<->block resolution, and 1,003-block MC 1.20.1 compilePlacementSpec sweep', () => {
  const { terrain: t } = createTerrainFixture(63);
  const target = p(5, 65, 5);

  const rep = validatePropsAgainstDefs(t.data.blocksByName.repeater, { delay: 3, facing: 'east', locked: true });
  assert.deepEqual(rep.expectedProps, { delay: 3, facing: 'east', locked: true });
  assert.ok(rep.allowedStateIds.length >= 1);
  assert.throws(() => validatePropsAgainstDefs(t.data.blocksByName.repeater, { delay: 5 }), { code: 'BAD_ARGUMENT' });
  assert.throws(() => validatePropsAgainstDefs(t.data.blocksByName.repeater, { facing: 'up' }), { code: 'BAD_ARGUMENT' });
  assert.throws(() => validatePropsAgainstDefs(t.data.blocksByName.repeater, { bogus: true }), { code: 'BAD_ARGUMENT' });

  assert.deepEqual(resolveItemToPlacementBlocks(t.data, 'torch'), ['torch', 'wall_torch']);
  assert.deepEqual(resolveItemToPlacementBlocks(t.data, 'oak_sign'), ['oak_sign', 'oak_wall_sign']);
  assert.deepEqual(resolveItemToPlacementBlocks(t.data, 'oak_hanging_sign'), ['oak_hanging_sign', 'oak_wall_hanging_sign']);
  assert.deepEqual(resolveItemToPlacementBlocks(t.data, 'white_banner'), ['white_banner', 'white_wall_banner']);
  assert.deepEqual(resolveItemToPlacementBlocks(t.data, 'skeleton_skull'), ['skeleton_skull', 'skeleton_wall_skull']);
  assert.deepEqual(resolveItemToPlacementBlocks(t.data, 'brain_coral_fan'), ['brain_coral_fan', 'brain_coral_wall_fan']);
  assert.deepEqual(resolveItemToPlacementBlocks(t.data, 'redstone'), ['redstone_wire']);
  assert.deepEqual(resolveItemToPlacementBlocks(t.data, 'string'), ['tripwire']);
  assert.deepEqual(resolveItemToPlacementBlocks(t.data, 'cocoa_beans'), ['cocoa']);
  assert.deepEqual(resolveItemToPlacementBlocks(t.data, 'wheat_seeds'), ['wheat']);
  assert.deepEqual(resolveItemToPlacementBlocks(t.data, 'powder_snow_bucket'), ['powder_snow']);
  assert.equal(isPlaceableBlockItem(t.data, 'stick'), false);
  assert.equal(isPlaceableBlockItem(t.data, 'diamond'), false);
  assert.equal(isPlaceableBlockItem(t.data, 'hopper'), true);
  assert.equal(isPlaceableBlockItem(t.data, 'redstone'), true);

  const UNPLACEABLE = new Set([
    'air', 'cave_air', 'void_air', 'water', 'lava', 'piston_head', 'moving_piston',
    'nether_portal', 'end_portal', 'end_gateway', 'bubble_column', 'frosted_ice',
    'fire', 'soul_fire', 'attached_pumpkin_stem', 'attached_melon_stem',
    'tall_seagrass', 'kelp_plant', 'weeping_vines_plant', 'twisting_vines_plant',
    'cave_vines_plant', 'big_dripleaf_stem', 'water_cauldron', 'lava_cauldron',
    'powder_snow_cauldron', 'candle_cake',
  ]);
  const allBlocks = Object.keys(t.data.blocksByName);
  assert.equal(allBlocks.length, 1003);
  for (const name of allBlocks) {
    const isWorldOnly = UNPLACEABLE.has(name) || name.startsWith('potted_') || name.endsWith('_candle_cake');
    if (isWorldOnly) {
      assert.throws(() => compilePlacementSpec(t, { pos: target, block: name }), { code: 'BAD_ARGUMENT' }, `expected ${name} to reject`);
    } else {
      const spec = compilePlacementSpec(t, { pos: target, block: name });
      assert.ok(spec.footprint.length >= 1 && spec.footprint[0].allowedStateIds.length >= 1, `expected ${name} to compile`);
    }
  }
});

test('W2A-3: exact 1.20.1 directional classes, attachables, scaffolding, double slab merge & WorldGeometry updates', () => {
  const { terrain: t, setBlock } = createTerrainFixture(63);
  const target = p(4, 65, 4);

  // Hopper
  assert.throws(() => compilePlacementSpec(t, { pos: target, block: 'hopper', props: { facing: 'up' } }), { code: 'BAD_ARGUMENT' });
  const hopperDown = compilePlacementSpec(t, { pos: target, block: 'hopper', props: { facing: 'down' } });
  assert.deepEqual(hopperDown.supportFaces, ['down', 'up']);
  const hopperEast = compilePlacementSpec(t, { pos: target, block: 'hopper', props: { facing: 'east' } });
  assert.deepEqual(hopperEast.supportFaces, ['east']);
  assert.equal(hopperEast.yawHint, null);
  assert.equal(hopperEast.pitchHint, null);

  // Support-normal aligned
  for (const b of ['shulker_box', 'light_blue_shulker_box', 'end_rod', 'lightning_rod', 'amethyst_cluster', 'ladder', 'tripwire_hook', 'cocoa']) {
    const spec = compilePlacementSpec(t, { pos: target, block: b, props: { facing: 'north' } });
    assert.deepEqual(spec.supportFaces, ['south'], `${b} facing north needs south support`);
  }

  // 6-way look-opposite & look-same
  for (const b of ['barrel', 'dispenser', 'dropper', 'piston', 'sticky_piston', 'command_block']) {
    const s = compilePlacementSpec(t, { pos: target, block: b, props: { facing: 'north' } });
    assert.equal(s.yawHint, Math.PI, `${b} facing north yawHint`);
  }
  const obsNorth = compilePlacementSpec(t, { pos: target, block: 'observer', props: { facing: 'north' } });
  assert.equal(obsNorth.yawHint, 0);
  const obsUp = compilePlacementSpec(t, { pos: target, block: 'observer', props: { facing: 'up' } });
  assert.equal(obsUp.pitchHint, Math.PI / 2);

  // 4-way horizontal look-opposite, look-same & 90 CW anvil
  for (const b of ['furnace', 'blast_furnace', 'smoker', 'ender_chest', 'carved_pumpkin', 'loom', 'stonecutter', 'beehive', 'chiseled_bookshelf', 'lectern', 'white_glazed_terracotta', 'repeater', 'comparator']) {
    const s = compilePlacementSpec(t, { pos: target, block: b, props: { facing: 'north' } });
    assert.equal(s.yawHint, Math.PI, `${b} facing north looks south`);
  }
  for (const b of ['oak_stairs', 'oak_door', 'red_bed', 'oak_fence_gate', 'campfire', 'soul_campfire']) {
    const s = compilePlacementSpec(t, { pos: target, block: b, props: { facing: 'north' } });
    assert.equal(s.yawHint, 0, `${b} facing north looks north`);
  }
  for (const b of ['anvil', 'chipped_anvil', 'damaged_anvil']) {
    const s = compilePlacementSpec(t, { pos: target, block: b, props: { facing: 'east' } });
    assert.ok(typeof s.yawHint === 'number');
  }

  // Attachables & scaffolding
  const leverCeil = compilePlacementSpec(t, { pos: target, block: 'lever', props: { face: 'ceiling', facing: 'north' } });
  assert.deepEqual(leverCeil.supportFaces, ['up']);
  const lanternHang = compilePlacementSpec(t, { pos: target, block: 'lantern', props: { hanging: true } });
  assert.deepEqual(lanternHang.supportFaces, ['up']);
  const scaff = compilePlacementSpec(t, { pos: target, block: 'scaffolding' });
  assert.equal(scaff.allowSupport(target, p(4, 64, 4)), true);
  setBlock(p(3, 65, 4), 'scaffolding');
  assert.equal(scaff.allowSupport(target, p(3, 65, 4)), true);
  assert.equal(scaff.allowSupport(target, p(5, 65, 4)), false); // side stone not valid scaffolding support

  // Double slab merge
  setBlock(p(2, 65, 2), { name: 'oak_slab', properties: { type: 'bottom', waterlogged: false } });
  const mergeBottom = compilePlacementSpec(t, { pos: p(2, 65, 2), block: 'oak_slab', props: { type: 'double' } });
  assert.equal(mergeBottom.inPlaceMerge, true);
  assert.equal(mergeBottom.existingSlabType, 'bottom');
  assert.deepEqual(mergeBottom.supportFaces, ['up']);
  assert.equal(mergeBottom.allowSupport(p(2, 65, 2), p(2, 65, 2)), true);
  assert.equal(mergeBottom.isFullBlock, true);
  assert.deepEqual(mergeBottom.collisionBoxes, [[0, 0, 0, 1, 1, 1]]);

  const geom = new WorldGeometry(t);
  const crouched = WorldGeometry.pose({ position: p(2, 65, 0), height: 1.8, eyeHeight: 1.62 }, { sneak: true });
  assert.equal(crouched.height, 1.5);
  assert.equal(crouched.eyeHeight, 1.27);
  assert.equal(typeof intersectRayBox, 'function');
  assert.equal(typeof raycastFirstHit, 'function');
  assert.equal(typeof hasExposedSurface, 'function');

  // Double slab merge surface hit
  const mergePose = WorldGeometry.pose({ position: { x: 2.5, y: 66, z: 4.5 } });
  const mergeHit = geom.hit('place', mergePose, p(2, 65, 2), { placementSpec: mergeBottom });
  assert.ok(mergeHit);
  assert.deepEqual(mergeHit.support, p(2, 65, 2));
  assert.deepEqual(mergeHit.normal, { x: 0, y: 1, z: 0 });

  // Multi-box hopper hit on exposed top face from eye position
  setBlock(p(6, 64, 6), 'hopper');
  const hopperPose = WorldGeometry.pose({ position: { x: 6.5, y: 65, z: 8.5 } });
  const hopperHit = geom.hit('use', hopperPose, p(6, 64, 6), { normal: { x: 0, y: 1, z: 0 } });
  assert.ok(hopperHit);
  assert.deepEqual(hopperHit.support, p(6, 64, 6));
  assert.deepEqual(hopperHit.normal, { x: 0, y: 1, z: 0 });
});

test('W2A-3: executeUse bed safety rail, non-mutating watchCells 0ms fence, container stamp, and 4C match predicates', async () => {
  const { EventEmitter } = await import('node:events');
  const { executeUse } = await import('../../dist/body/v5/use-executor.js');
  const { ActionTxnManager } = await import('../../dist/body/action-txn.js');
  const { PlacementVerifier } = await import('../../dist/body/placement-verifier.js');
  const { BlockWritePolicy } = await import('../../dist/policy/block-write-policy.js');

  const blocks = new Map();
  const leverOffId = tStateId('lever', { face: 'floor', facing: 'north', powered: false });
  blocks.set('2,64,2', { name: 'red_bed', stateId: tStateId('red_bed', { facing: 'north', part: 'foot' }), properties: { facing: 'north', part: 'foot' } });
  blocks.set('3,64,2', { name: 'bell', stateId: tStateId('bell', { attachment: 'floor', facing: 'north' }), properties: {} });
  blocks.set('4,64,2', { name: 'lever', stateId: leverOffId, properties: { face: 'floor', facing: 'north', powered: false } });
  blocks.set('5,64,2', { name: 'chest', stateId: tStateId('chest', { facing: 'north', type: 'single' }), properties: { facing: 'north', type: 'single' } });
  blocks.set('6,64,2', { name: 'oak_slab', stateId: tStateId('oak_slab', { type: 'bottom', waterlogged: false }), properties: { type: 'bottom', waterlogged: false } });

  function tStateId(name, wantProps) {
    const def = createTerrainFixture(63).terrain.data.blocksByName[name];
    for (let id = def.minStateId; id <= def.maxStateId; id++) {
      const p = blockProperties(def, id);
      if (Object.entries(wantProps).every(([k, v]) => p[k] === v)) return id;
    }
    return def.defaultState;
  }

  const rawTerrain = new TerrainView({
    blockAt: (pos) => {
      const k = key({ x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) });
      if (blocks.has(k)) return blocks.get(k);
      return Math.floor(pos.y) <= 63 ? { name: 'stone' } : { name: 'air' };
    },
  });
  const policy = new BlockWritePolicy({ requireAuthorizedZones: false });
  const packets = [];
  const slotsMap = new Map([[36, { name: 'oak_slab', count: 4 }]]);
  const bot = Object.assign(new EventEmitter(), {
    _client: { write: (n, d) => { packets.push({ n, d }); return true; } },
    entity: { position: { x: 4.5, y: 64, z: 4.5 }, yaw: 0, pitch: 0, height: 1.8, eyeHeight: 1.62, onGround: true },
    game: { dimension: 'the_nether' },
    quickBarSlot: 0,
    heldItem: { name: 'oak_slab', count: 4 },
    inventory: { slots: [] },
    currentWindow: null,
    entities: {},
    setControlState: () => {},
    lookAt: async () => {},
    look: async () => {},
  });
  const driver = Object.assign(new EventEmitter(), {
    epoch: 1,
    data: rawTerrain.data,
    blockPolicy: policy,
    profile: { name: 'free' },
    session: { bot, ended: false, slotReceipt: 1, shieldRaised: false, armorSeq: 0, craftingSeq: 0 },
    ledger: { seq: 1, craftingSeq: 0, armorSeq: 0, windowGeneration: 0, slots: slotsMap, armorSlots: new Map(), craftingSlots: new Map(), item: (i) => slotsMap.get(i) ?? null },
    rawBlock: (pos) => blocks.get(key({ x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) })) ?? { name: 'air', stateId: 0, properties: {} },
    observedBlock: (pos) => blocks.get(key({ x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) })) ?? null,
    blockAt: (pos) => driver.rawBlock(pos),
    authoritativeCount: (name) => name === 'oak_slab' ? 4 : 0,
    authoritativeInventorySeq: () => 1,
    terrain: () => rawTerrain,
    geometry: () => new WorldGeometry(rawTerrain),
    workPose: () => WorldGeometry.pose(bot.entity),
    workHit: (mode, pos, b, opts) => new WorldGeometry(rawTerrain).hit(mode, WorldGeometry.pose(b.entity), pos, opts),
    placeHit: (pos, b, allowSupport, sneak, witness, opts) => new WorldGeometry(rawTerrain).ready('place', WorldGeometry.pose(b.entity, { sneak }), pos, { ...opts, allowSupport, witness, sneak }),
    aimOnWire: async () => {},
    bedWorks: () => bot.game.dimension === 'overworld',
    operation: (_ctx, fn) => fn({ bot, guard: () => {}, signal: new AbortController().signal, epoch: 1 }),
  });
  const verifier = new PlacementVerifier(driver, { timeoutMs: 250 });
  driver.verifier = verifier;
  driver.actionTxn = new ActionTxnManager({ body: driver, placementVerifier: verifier, ledger: driver.ledger });

  // 1. P0 Bed safety rail in Nether
  const bedRes = await executeUse(driver, { via: 'block', aim: { pos: p(2, 64, 2) } });
  assert.equal(bedRes.status, 'blocked');
  assert.equal(bedRes.reason, 'bed_explodes_in_dimension');
  assert.equal(bedRes.dispatch, 'notSent');

  // 2. Non-mutating bell probe uses watchCells (0ms fence, not fenced after)
  bot.game.dimension = 'overworld';
  const bellRes = await executeUse(driver, { via: 'block', aim: { pos: p(3, 64, 2) }, timeoutMs: 40 });
  assert.equal(bellRes.dispatch, 'sent');
  assert.equal(verifier.isWriteLocked(p(3, 64, 2)), false);

  // 3. Lever toggle uses deterministic match & 600ms fence
  const leverRes = await executeUse(driver, { via: 'block', aim: { pos: p(4, 64, 2) }, timeoutMs: 120 });
  assert.equal(leverRes.effects, 'unknown');
  assert.equal(verifier.isWriteLocked(p(4, 64, 2)), true);
  driver.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: p(4, 64, 2), state: 'lever', stateId: leverOffId, properties: { powered: false } });
  assert.equal(verifier.isWriteLocked(p(4, 64, 2)), false);

  // 4. Double slab merge placement works end-to-end via executeUse
  const doubleSlabId = tStateId('oak_slab', { type: 'double', waterlogged: false });
  packets.length = 0;
  const slabPromise = executeUse(driver, {
    via: 'block',
    aim: { pos: p(6, 64, 2), normal: { x: 0, y: 1, z: 0 } },
    want: { block: 'oak_slab', props: { type: 'double' } },
    timeoutMs: 250,
  });
  setTimeout(() => {
    driver.emit('serverBlock', { epoch: 1, dimension: 'overworld', pos: p(6, 64, 2), state: 'oak_slab', stateId: doubleSlabId, properties: { type: 'double', waterlogged: false } });
  }, 15);
  const slabRes = await slabPromise;
  assert.equal(slabRes.status, 'ok');
  assert.equal(slabRes.effects, 'confirmed');
});
