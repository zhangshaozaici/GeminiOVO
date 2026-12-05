import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';

import { ERROR_CODES as E } from '../../dist/contracts/index.js';
import { BlockWritePolicy } from '../../dist/policy/index.js';
import { Goals, Locomotion, TerrainView } from '../../dist/body/navigation/index.js';
import { EntityIndex, NavigationMovements, routeSpec, startMove } from '../../dist/body/navigation/movements.js';
import { navigationGoal } from '../../dist/body/navigation/goals.js';
import { bridgeCandidates } from '../../dist/body/navigation/bridging.js';
import { parkourCandidates } from '../../dist/body/navigation/parkour.js';
import { planBoatCrossing } from '../../dist/body/navigation/water-and-boat.js';
import { executeControl } from '../../dist/body/v5/control-executor.js';
import { digAndPlaceDriverMethods } from '../../dist/body/v5/dig-and-place-driver.js';

const v3 = (x, y, z) => new Vec3(x, y, z);
const pt = (x, y = 64, z = 0) => ({ x, y, z });

function makeWorld(fn) {
  return new TerrainView({
    blockAt(p) {
      const res = fn(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
      if (res == null) return null;
      return typeof res === 'string' ? { name: res } : res;
    },
  });
}

test('B-3 & #15: Bridging allows harmless replaceable plants in clearance layer, +-bank heights, soul_sand banks, and cliff-adjacent StairBridge', () => {
  // 1. Gap at x=1..2 with crimson_roots on starting cell (0,64,0) and far bank (3,64,0), while placement cells (1,63,0)/(2,63,0) stay air
  const rootsWorld = makeWorld((x, y, z) => {
    if (z !== 0) return y <= 63 ? 'netherrack' : 'air';
    if (y <= 55) return 'netherrack';
    if (y <= 63) return (x <= 0 || x >= 3) ? 'netherrack' : 'air';
    if (y === 64 && (x === 0 || x === 3)) return 'crimson_roots';
    return 'air';
  });
  const spec = routeSpec({ mode: 'wilderness', maxPlace: 8, maxBreak: 0 });
  const bp = new BlockWritePolicy();
  const mv = new NavigationMovements({
    terrain: rootsWorld,
    spec,
    blockPolicy: bp,
    goal: navigationGoal(Goals.stand(pt(3, 64, 0)), rootsWorld),
    bridgeSupply: [{ material: 'cobblestone', slot: 36, count: 16, held: true }],
  });
  const bridges = [...mv.neighbors(startMove(pt(0, 64, 0), 0, 8))];
  assert.ok(bridges.some((b) => b && b.primitive === 'BridgeAcross' && b.toPlace?.length === 2));

  // Placement cell itself still strictly requires isAir (crimson_roots in placement cell x=1,y=63 rejected)
  const blockedPlacementWorld = makeWorld((x, y, z) => {
    if (y <= 62) return 'netherrack';
    if (y === 63 && z === 0 && x === 1) return 'crimson_roots';
    if (y === 63) return (x <= 0 || x >= 2) ? 'netherrack' : 'air';
    return 'air';
  });
  const mvBlocked = new NavigationMovements({
    terrain: blockedPlacementWorld,
    spec,
    blockPolicy: bp,
    goal: navigationGoal(Goals.stand(pt(2, 64, 0)), blockedPlacementWorld),
    bridgeSupply: [{ material: 'cobblestone', slot: 36, count: 16, held: true }],
  });
  const blockedBridges = [...mvBlocked.neighbors(startMove(pt(0, 64, 0), 0, 8))];
  assert.equal(blockedBridges.filter((b) => b && b.primitive === 'BridgeAcross').length, 0);

  // 2. -2 drop bank & soul_sand far bank
  const dropWorld = makeWorld((x, y, z) => {
    if (z !== 0) return 'air';
    if (x <= 0 && y <= 63) return 'netherrack';
    if (x >= 2 && y <= 61) return x === 2 && y === 61 ? 'soul_sand' : 'netherrack';
    if (y <= 55) return 'netherrack';
    return 'air';
  });
  const dropSpec = routeSpec({ mode: 'wilderness', maxPlace: 8, maxDropDown: 3 });
  const mvDrop = new NavigationMovements({
    terrain: dropWorld,
    spec: dropSpec,
    blockPolicy: bp,
    goal: navigationGoal(Goals.stand(pt(2, 61.875, 0)), dropWorld),
    bridgeSupply: [{ material: 'cobblestone', slot: 36, count: 16, held: true }],
  });
  const dropBridges = [...mvDrop.neighbors(startMove(pt(0, 64, 0), 0, 8))];
  assert.ok(dropBridges.some((b) => b && b.primitive === 'BridgeAcross' && b.outlet?.x === 2));

  // 3. StairBridge right next to a solid cliff face at x=2,y=64 (previously filtered out by L350)
  const cliffWorld = makeWorld((x, y, z) => {
    if (z !== 0) return 'air';
    if (x <= 0 && y <= 63) return 'stone';
    if (x >= 2 && y <= 64) return 'stone';
    if (y <= 60) return 'stone';
    return 'air';
  });
  const mvCliff = new NavigationMovements({
    terrain: cliffWorld,
    spec,
    blockPolicy: bp,
    goal: navigationGoal(Goals.stand(pt(2, 65, 0)), cliffWorld),
    bridgeSupply: [{ material: 'cobblestone', slot: 36, count: 16, held: true }],
  });
  const stairBridges = [...mvCliff.neighbors(startMove(pt(0, 64, 0), 0, 8))];
  assert.ok(stairBridges.some((b) => b && b.primitive === 'StairBridge' && b.outlet?.x === 2 && b.outlet?.y === 65));
});

test('#13, #58, #101: Hazard blocks, cobweb, portals, and sculk sensor classification + Locomotion complement invariant', () => {
  const t = makeWorld((x, y, z) => {
    if (y <= 63) return x === 0 && z === 0 ? 'magma_block' : 'stone';
    if (y === 64 && x === 2 && z === 0) return 'cobweb';
    if (y === 64 && x === 4 && z === 0) return 'nether_portal';
    if (y === 64 && x === 6 && z === 0) return 'wither_rose';
    if (y === 64 && x === 8 && z === 0) return 'sculk_sensor';
    return 'air';
  });
  assert.equal(t.at(pt(2, 64, 0)).isHazard, true);
  assert.equal(t.at(pt(4, 64, 0)).isPortal, true);
  assert.equal(t.at(pt(4, 64, 0)).isHazard, true);
  assert.equal(t.at(pt(6, 64, 0)).isHazard, true);
  assert.equal(t.at(pt(8, 64, 0)).isSculkSensor, true);

  // Standing on magma_block without fire resistance -> hazard_block + valid escape exit
  const magmaMotion = new Locomotion({
    t,
    bot: { entity: { position: v3(0.5, 64, 0.5), eyeHeight: 1.62, effects: {} }, entities: {} },
  });
  assert.equal(magmaMotion.hazard(), 'hazard_block');
  assert.ok(magmaMotion.findHazardExit('hazard_block'));

  // Standing in cobweb -> cobweb hazard + valid escape exit
  const webMotion = new Locomotion({
    t,
    bot: { entity: { position: v3(2.5, 64, 0.5), eyeHeight: 1.62, effects: {} }, entities: {} },
  });
  assert.equal(webMotion.hazard(), 'cobweb');
  assert.ok(webMotion.findHazardExit('cobweb'));

  // Standing in nether_portal -> portal hazard
  const portalMotion = new Locomotion({
    t,
    bot: { entity: { position: v3(4.5, 64, 0.5), eyeHeight: 1.62, effects: {} }, entities: {} },
  });
  assert.equal(portalMotion.hazard(), 'portal');
});

test('#14, #20, #91: Non-integer diagonals, ladder/scaffolding edges, and all 3 farmland trample guards', async () => {
  // #20: Diagonal from dirt_path (63.9375) to grass_block (64.0)
  const pathWorld = makeWorld((x, y, z) => {
    if (y <= 62) return 'stone';
    if (y === 63) return (x === 0 && z === 0) ? 'dirt_path' : 'grass_block';
    return 'air';
  });
  const mvPath = new NavigationMovements({
    terrain: pathWorld,
    spec: routeSpec('safe'),
    goal: navigationGoal(Goals.stand(pt(1, 64, 1)), pathWorld),
  });
  const diagEdges = [...mvPath.neighbors(startMove({ x: 0, y: 63.9375, z: 0, medium: 'ground' }, 0, 0))];
  assert.ok(diagEdges.some((e) => e && e.x === 1 && e.z === 1 && e.y === 64));

  // #14: Horizontal ladder climb entry + scaffolding top exit
  const climbWorld = makeWorld((x, y, z) => {
    if (y <= 63) return 'stone';
    if (x === 1 && z === 0 && (y === 64 || y === 65)) return 'ladder';
    if (x === 5 && z === 0 && y === 64) return 'scaffolding';
    return 'air';
  });
  const mvClimb = new NavigationMovements({
    terrain: climbWorld,
    spec: routeSpec('safe'),
    goal: navigationGoal(Goals.stand(pt(1, 65, 0)), climbWorld),
  });
  const ladderEntries = [...mvClimb.neighbors(startMove(pt(0, 64, 0), 0, 0))];
  assert.ok(ladderEntries.some((e) => e && e.x === 1 && e.y === 64 && e.motion === 'climb'));
  const scaffExits = [...mvClimb.neighbors(startMove({ x: 5, y: 64, z: 0, medium: 'climb' }, 0, 0))];
  assert.ok(scaffExits.some((e) => e && e.x === 5 && e.y === 65 && e.motion === 'climb'));

  // #91 Guard 1: 0.5m drop from slab onto farmland must NOT generate a walk edge
  const farmDropWorld = makeWorld((x, y, z) => {
    if (y <= 62) return 'dirt';
    if (y === 63 && x === 0 && z === 0) return 'stone';
    if (y === 64 && x === 0 && z === 0) return { name: 'oak_slab', properties: { type: 'bottom' } };
    if (y === 63 && x === 1 && z === 0) return 'farmland';
    return 'air';
  });
  const mvFarm = new NavigationMovements({
    terrain: farmDropWorld,
    spec: routeSpec('safe'),
    goal: navigationGoal(Goals.stand(pt(1, 63.9375, 0)), farmDropWorld),
  });
  const farmEdges = [...mvFarm.neighbors(startMove({ x: 0, y: 64.5, z: 0, medium: 'ground' }, 0, 0))];
  assert.equal(farmEdges.some((e) => e && e.x === 1 && e.z === 0), false);

  // #91 Guard 2: Parkour landing/runOut on farmland blocked
  const pkFarmWorld = makeWorld((x, y, z) => {
    if (y <= 62) return 'stone';
    if (y === 63 && z === 0) {
      if (x === 1) return 'air';
      if (x === 2) return 'farmland';
      return 'stone';
    }
    return 'air';
  });
  const pkCands = [...parkourCandidates(pkFarmWorld, pt(0, 64, 0), routeSpec({ mode: 'safe', allowParkour: true }), null)];
  assert.equal(pkCands.some((m) => m.landing.x === 2), false);

  // #91 Guard 3: prepareJumpPlacement refuses when standing on farmland
  const fakeHost = {
    _placementTerrain: () => makeWorld((x, y, z) => (y === 63 ? 'farmland' : y < 63 ? 'dirt' : 'air')),
  };
  await assert.rejects(
    () => digAndPlaceDriverMethods.prepareJumpPlacement.call(
      fakeHost,
      { bot: { entity: { position: v3(0.5, 63.9375, 0.5) } }, guard() {}, signal: new AbortController().signal },
      {},
      {},
    ),
    { code: E.POLICY_DENIED },
  );
});

test('#72 & #93: Pufferfish padding, bubble_column boat rejection, and safe dismount guard', async () => {
  // #72: Pufferfish gets safety padding in EntityIndex
  const idx = new EntityIndex({
    1: { id: 1, name: 'pufferfish', type: 'water_creature', position: pt(5, 62, 0), width: 0.7, height: 0.7 },
  });
  assert.equal(idx.occupies(pt(3, 62, 0), pt(4, 62, 0)), true);

  // #72: planBoatCrossing rejects routes crossing bubble_column
  const bubbleOcean = makeWorld((x, y) => {
    if (y <= 60) return 'stone';
    if (y <= 63) return x === 5 ? 'bubble_column' : 'water';
    return 'air';
  });
  const plan = planBoatCrossing(bubbleOcean, pt(0, 63, 0), pt(10, 63, 0), { inventory: { oak_boat: 1 } });
  assert.equal(plan.recommended, false);
  assert.equal(plan.reason, 'bubble_column_hazard');

  // #93: executeControl({ action: 'dismount' }) refuses when surrounded by lava
  const lavaSea = makeWorld((_x, y) => (y <= 63 ? 'lava' : 'air'));
  const fakeDriver = {
    terrain: () => lavaSea,
    operation: async (_ctx, fn) => fn({
      bot: { vehicle: { id: 99 }, entity: { position: v3(0.5, 64, 0.5) } },
      guard() {},
      signal: new AbortController().signal,
    }),
  };
  const dismountRes = await executeControl(fakeDriver, { action: 'dismount' });
  assert.equal(dismountRes.status, 'blocked');
  assert.equal(dismountRes.reason, 'unsafe_dismount_location');
});
