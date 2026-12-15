import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import minecraftData from 'minecraft-data';
import { BlockWritePolicy } from '../../dist/policy/index.js';
import { PlacementVerifier } from '../../dist/body/placement-verifier.js';
import { Goals, NavigationEngine, TerrainView } from '../../dist/body/navigation/index.js';

const MC_DATA = minecraftData('1.20.1');
const WORLD_KEY = 'local.seed-0123456789abcdef';

function resolveStateId(def, properties = {}) {
  if (!def?.states?.length || !Object.keys(properties).length) return def?.defaultState ?? 0;
  let offset = 0;
  for (const st of def.states) {
    const raw = properties[st.name];
    let idx = 0;
    if (st.type === 'bool') {
      idx = raw === true || raw === 'true' ? 0 : 1;
    } else if (Array.isArray(st.values)) {
      const found = st.values.indexOf(String(raw));
      idx = found >= 0 ? found : 0;
    }
    offset = offset * st.num_values + idx;
  }
  return def.minStateId + offset;
}

function createVoxelWorld() {
  const map = new Map();
  const k = (x, y, z) => `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
  const mk = (x, y, z, name, properties = {}) => {
    const def = MC_DATA.blocksByName[name] ?? MC_DATA.blocksByName.air;
    const isAir = name === 'air';
    const isDoor = name.endsWith('_door');
    return {
      name,
      position: { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) },
      stateId: resolveStateId(def, properties),
      diggable: !isAir && def.diggable !== false,
      hardness: def.hardness ?? 0,
      boundingBox: isAir || (isDoor && properties.open) ? 'empty' : 'block',
      shapes: isAir || (isDoor && properties.open) ? [] : isDoor ? [[0, 0, 0, 0.1875, 1, 1]] : [[0, 0, 0, 1, 1, 1]],
      properties,
    };
  };
  return {
    set(x, y, z, name, props = {}) { map.set(k(x, y, z), mk(x, y, z, name, props)); },
    fill(x0, y0, z0, x1, y1, z1, name) {
      for (let x = Math.min(x0, x1); x <= Math.max(x0, x1); x++)
        for (let y = Math.min(y0, y1); y <= Math.max(y0, y1); y++)
          for (let z = Math.min(z0, z1); z <= Math.max(z0, z1); z++)
            this.set(x, y, z, name);
    },
    blockAt(pos) {
      const fx = Math.floor(pos.x), fy = Math.floor(pos.y), fz = Math.floor(pos.z);
      return map.get(`${fx},${fy},${fz}`) ?? mk(fx, fy, fz, 'air');
    },
  };
}

function makeNavRig({
  world,
  start,
  policy,
  scaffolds = 0,
  onDig = null,
  onPlace = null,
  onDoor = null,
  onAdvance = null,
} = {}) {
  const digCalls = [];
  const placeCalls = [];
  const doorCalls = [];
  const bot = Object.assign(new EventEmitter(), {
    entity: {
      position: { x: start.x + 0.5, y: start.y, z: start.z + 0.5 },
      velocity: { x: 0, y: 0, z: 0 },
      onGround: true,
      yaw: 0,
      pitch: 0,
      width: 0.6,
      height: 1.8,
      eyeHeight: 1.62,
      effects: {},
    },
    game: { dimension: 'overworld', gameMode: 'survival' },
    health: 20,
    food: 20,
    entities: {},
    quickBarSlot: 0,
    heldItem: scaffolds > 0 ? { name: 'cobblestone', count: scaffolds, slot: 36 } : null,
    inventory: {
      slots: (() => {
        const s = new Array(46).fill(null);
        if (scaffolds > 0) s[36] = { name: 'cobblestone', count: scaffolds, slot: 36 };
        return s;
      })(),
    },
    clearControlStates() {},
    setControlState() {},
    async lookAt() {},
  });

  const body = Object.assign(new EventEmitter(), {
    epoch: 1,
    dimension: () => 'overworld',
    observedBlock: (p) => world.blockAt(p),
    rawBlock: (p) => world.blockAt(p),
    blockAt: (p) => world.blockAt(p),
    authoritativeCount: (name) => (name === 'cobblestone' ? scaffolds : 0),
    authoritativeInventorySeq: () => 1,
    ledger: {
      inventoryStateStale: false,
      item: (slot) => bot.inventory.slots[slot] ?? null,
    },
    toolSnapshot: () => ({
      heldSlot: 36,
      usableTools: [{ slot: 37, name: 'iron_pickaxe', remaining: 200, maxDurability: 250, durabilityUsed: 50 }],
    }),
    preparePlacement: async () => () => {},
  });

  const terrain = new TerrainView({ blockAt: (p) => world.blockAt(p) }, MC_DATA);
  const verifier = new PlacementVerifier(body, { digConfirmTimeoutMs: 500, confirmationTimeoutMs: 500 });

  let clock = 0;
  const host = {
    bot,
    body,
    terrain,
    verifier,
    worldProfile: 'local',
    blockPolicy: policy,
    dimension: () => 'overworld',
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    rawBlock: (p) => world.blockAt(p),
    miningCost: () => 250,
    advanceVoxel(edge) {
      bot.entity.position = { x: edge.x + 0.5, y: edge.y, z: edge.z + 0.5 };
      onAdvance?.(edge);
    },
    async cut(b, pos, authorize) {
      authorize(pos);
      digCalls.push({ x: pos.x, y: pos.y, z: pos.z, name: b?.name ?? null });
      onDig?.(pos);
      world.set(pos.x, pos.y, pos.z, 'air');
      body.emit('serverBlock', {
        epoch: 1,
        dimension: 'overworld',
        pos: { x: pos.x, y: pos.y, z: pos.z },
        state: 'air',
        rawName: 'air',
        stateId: MC_DATA.blocksByName.air.defaultState,
      });
    },
    async useDoor(pos) {
      doorCalls.push({ x: pos.x, y: pos.y, z: pos.z });
      onDoor?.(pos);
      const cur = world.blockAt(pos);
      const openProps = { ...(cur?.properties ?? {}), open: true };
      world.set(pos.x, pos.y, pos.z, cur.name, openProps);
      const partnerY = openProps.half === 'upper' ? pos.y - 1 : pos.y + 1;
      const partner = world.blockAt({ x: pos.x, y: partnerY, z: pos.z });
      if (partner?.name === cur.name) {
        world.set(pos.x, partnerY, pos.z, partner.name, { ...(partner.properties ?? {}), open: true });
      }
      queueMicrotask(() => {
        for (const py of [pos.y, partnerY]) {
          const updated = world.blockAt({ x: pos.x, y: py, z: pos.z });
          if (updated?.name === cur.name) {
            body.emit('serverBlock', {
              epoch: 1,
              dimension: 'overworld',
              pos: { x: pos.x, y: py, z: pos.z },
              state: updated.name,
              rawName: updated.name,
              stateId: updated.stateId,
              properties: updated.properties,
            });
          }
        }
      });
      return true;
    },
  };

  body.sendPlacement = async (packet) => {
    placeCalls.push({ x: packet.pos.x, y: packet.pos.y, z: packet.pos.z, block: packet.block });
    onPlace?.(packet.pos);
    world.set(packet.pos.x, packet.pos.y, packet.pos.z, packet.block);
    body.emit('serverBlock', {
      epoch: 1,
      dimension: 'overworld',
      pos: packet.pos,
      state: packet.block,
      rawName: packet.block,
      stateId: MC_DATA.blocksByName[packet.block]?.defaultState,
    });
    return true;
  };

  return { engine: new NavigationEngine(host), bot, body, host, digCalls, placeCalls, doorCalls };
}

test('Navigation detours around protected wall instead of digging shortcut, while walking & opening wooden doors inside confirmed home zone', async () => {
  const world = createVoxelWorld();
  // Floor from x=-2..10, z=-4..6 at y=63
  world.fill(-2, 63, -4, 10, 63, 6, 'stone');
  // Protected house wall along x=3 from z=-1..2 (y=64..66), with a passable detour around z=3
  world.fill(3, 64, -1, 3, 66, 2, 'dirt');
  // Add a wooden door in a separate room wall at x=6, z=0 (passable doorway inside the confirmed home zone)
  world.fill(6, 64, -4, 6, 66, 6, 'stone');
  world.set(6, 64, 0, 'oak_door', { facing: 'east', half: 'lower', hinge: 'left', open: false, powered: false });
  world.set(6, 65, 0, 'oak_door', { facing: 'east', half: 'upper', hinge: 'left', open: false, powered: false });

  const policy = new BlockWritePolicy();
  policy.setWorldScope({ worldKey: WORLD_KEY, verified: true });
  policy.setWorldProtectionZones([{
    id: 'home-zone',
    worldKey: WORLD_KEY,
    dimension: 'overworld',
    label: '家',
    min: { x: 1, y: 63, z: -2 },
    max: { x: 8, y: 68, z: 3 },
  }]);

  // 1. Wilderness mode with generous break/place budget MUST still detour around protected wall at x=3,
  // walk through protected air, and open the wooden door at (6,64,0) inside the confirmed home zone.
  const rig = makeNavRig({ world, start: { x: 0, y: 64, z: 0 }, policy, scaffolds: 16 });
  const res = await rig.engine.run(Goals.within({ x: 8.5, y: 64, z: 0.5 }, 0.5), {
    mode: 'wilderness',
    maxBreak: 8,
    maxPlace: 8,
    allowOpenDoors: true,
    timeoutMs: 5000,
  });
  assert.equal(res.reached, true, `expected legal detour + door arrival, got reason=${res.reason}`);
  assert.equal(rig.digCalls.length, 0, 'must NOT dig protected wall shortcut');
  assert.equal(rig.placeCalls.length, 0, 'must NOT place blocks inside protected zone');
  assert.equal(res.edits.broken, 0);
  assert.equal(res.edits.placed, 0);
  assert.ok(rig.doorCalls.some((d) => d.x === 6 && (d.y === 64 || d.y === 65) && d.z === 0), 'must open wooden door inside confirmed home zone');

  // 2. Local profile protectedRegions hard ban STILL blocks wooden doors even inside a confirmed home zone
  world.set(6, 64, 0, 'oak_door', { facing: 'east', half: 'lower', hinge: 'left', open: false, powered: false });
  world.set(6, 65, 0, 'oak_door', { facing: 'east', half: 'upper', hinge: 'left', open: false, powered: false });
  policy.addProtectedRegion({
    id: 'local-door-ban',
    worldProfile: 'local',
    dimension: 'overworld',
    min: { x: 6, y: 64, z: 0 },
    max: { x: 6, y: 65, z: 0 },
  });
  const rigBanned = makeNavRig({ world, start: { x: 5, y: 64, z: 0 }, policy, scaffolds: 16 });
  const bannedRes = await rigBanned.engine.run(Goals.within({ x: 8.5, y: 64, z: 0.5 }, 0.5), {
    mode: 'wilderness',
    maxBreak: 8,
    maxPlace: 8,
    allowOpenDoors: true,
    timeoutMs: 3000,
  });
  assert.equal(bannedRes.reached, false, 'local profile ban must not be overridden by confirmed home zone');
  assert.equal(rigBanned.doorCalls.length, 0, 'must not open locally banned door');
  assert.equal(rigBanned.digCalls.length, 0, 'must not dig protected wall');
});

test('Explicit zero break/place budgets remain enforced outside protection zones', async () => {
  const world = createVoxelWorld();
  world.fill(-1, 63, -2, 6, 63, 4, 'stone');
  // Unprotected dirt wall blocking direct line at x=2, z=-2..2; detour open at z=3
  world.fill(2, 64, -2, 2, 66, 2, 'dirt');
  const policy = new BlockWritePolicy();

  const rigDetour = makeNavRig({ world, start: { x: 0, y: 64, z: 0 }, policy, scaffolds: 16 });
  const detourRes = await rigDetour.engine.run(Goals.within({ x: 4.5, y: 64, z: 0.5 }, 0.5), {
    mode: 'wilderness',
    maxBreak: 0,
    maxPlace: 0,
    timeoutMs: 4000,
  });
  assert.equal(detourRes.reached, true, `expected detour arrival, got reason=${detourRes.reason}`);
  assert.equal(rigDetour.digCalls.length, 0);
  assert.equal(rigDetour.placeCalls.length, 0);

  // Seal the detour completely so digging would be the ONLY path; maxBreak:0 must refuse
  world.fill(2, 64, 3, 2, 66, 4, 'dirt');
  const rigBlocked = makeNavRig({ world, start: { x: 0, y: 64, z: 0 }, policy, scaffolds: 16 });
  const blockedRes = await rigBlocked.engine.run(Goals.within({ x: 4.5, y: 64, z: 0.5 }, 0.5), {
    mode: 'safe',
    maxBreak: 0,
    maxPlace: 0,
    timeoutMs: 3000,
  });
  assert.equal(blockedRes.reached, false);
  assert.equal(rigBlocked.digCalls.length, 0);
  assert.equal(rigBlocked.placeCalls.length, 0);
});

test('Post-plan dynamic protection triggers pre-action re-check: replans around wall when detour exists, stops cleanly with zero writes when no route exists', async () => {
  const makeWallWorld = (sealDetour) => {
    const world = createVoxelWorld();
    world.fill(-1, 63, -3, 7, 63, 9, 'stone');
    // Wide dirt wall at x=3, z=-3..7 so digging at z=0 is strictly shorter than detouring at z=8
    world.fill(3, 64, -3, 3, 66, sealDetour ? 9 : 7, 'dirt');
    return world;
  };
  const activateHomeZone = (policy, maxZ = 7) => {
    policy.setWorldScope({ worldKey: WORLD_KEY, verified: true });
    policy.setWorldProtectionZones([{
      id: 'mid-route-home',
      worldKey: WORLD_KEY,
      dimension: 'overworld',
      label: '新圈的家',
      min: { x: 2, y: 63, z: -3 },
      max: { x: 4, y: 68, z: maxZ },
    }]);
  };

  // Case A: Initial plan chooses digging through x=3,z=0; protection added once bot reaches x=2,z=0 -> MUST replan onto detour at z=8 and arrive with ZERO digs!
  const detourWorld = makeWallWorld(false);
  const detourPolicy = new BlockWritePolicy();
  let zoneAddedA = false;
  const rigA = makeNavRig({
    world: detourWorld,
    start: { x: 0, y: 64, z: 0 },
    policy: detourPolicy,
    scaffolds: 8,
    onAdvance(edge) {
      if (!zoneAddedA && edge.x === 2 && edge.z === 0) {
        zoneAddedA = true;
        activateHomeZone(detourPolicy);
      }
    },
  });
  const resA = await rigA.engine.run(Goals.within({ x: 5.5, y: 64, z: 0.5 }, 0.5), {
    mode: 'wilderness',
    maxBreak: 4,
    maxPlace: 4,
    timeoutMs: 5000,
  });
  assert.equal(zoneAddedA, true, 'initial plan must head straight for the unprotected wall shortcut at (2,64,0)');
  assert.equal(resA.reached, true, `expected dynamic replan onto legal detour, got reason=${resA.reason}`);
  assert.equal(rigA.digCalls.length, 0, 'zero digs allowed after dynamic protection');
  assert.equal(rigA.placeCalls.length, 0, 'zero places allowed after dynamic protection');

  // Case B: Same dynamic protection mid-route when NO legal detour exists -> stops cleanly with zone_denied and ZERO writes
  const sealedWorld = makeWallWorld(true);
  const sealedPolicy = new BlockWritePolicy();
  let zoneAddedB = false;
  const rigB = makeNavRig({
    world: sealedWorld,
    start: { x: 0, y: 64, z: 0 },
    policy: sealedPolicy,
    scaffolds: 8,
    onAdvance(edge) {
      if (!zoneAddedB && edge.x === 2 && edge.z === 0) {
        zoneAddedB = true;
        activateHomeZone(sealedPolicy, 9);
      }
    },
  });
  const resB = await rigB.engine.run(Goals.within({ x: 5.5, y: 64, z: 0.5 }, 0.5), {
    mode: 'wilderness',
    maxBreak: 4,
    maxPlace: 4,
    timeoutMs: 4000,
  });
  assert.equal(zoneAddedB, true, 'test must trigger dynamic protection mid-route');
  assert.equal(resB.reached, false);
  assert.equal(resB.reason, 'zone_denied');
  assert.equal(rigB.digCalls.length, 0);
  assert.equal(rigB.placeCalls.length, 0);

  // Case C: Pillar-up placement planned when unprotected, protection added over pillar cell before send -> zero placements emitted
  const pillarWorld = createVoxelWorld();
  pillarWorld.fill(0, 63, 0, 3, 63, 0, 'stone');
  pillarWorld.fill(2, 64, 0, 3, 64, 0, 'stone'); // 2-block step up at x=2..3 requires pillaring at (1,64,0)
  pillarWorld.fill(2, 65, 0, 3, 65, 0, 'stone');
  const pillarPolicy = new BlockWritePolicy();
  let zoneAddedC = false;
  const rigC = makeNavRig({
    world: pillarWorld,
    start: { x: 0, y: 64, z: 0 },
    policy: pillarPolicy,
    scaffolds: 8,
    onAdvance(edge) {
      if (!zoneAddedC && edge.x >= 1) {
        zoneAddedC = true;
        pillarPolicy.setWorldScope({ worldKey: WORLD_KEY, verified: true });
        pillarPolicy.setWorldProtectionZones([{
          id: 'pillar-home',
          worldKey: WORLD_KEY,
          dimension: 'overworld',
          label: '家',
          min: { x: 1, y: 63, z: -1 },
          max: { x: 3, y: 68, z: 1 },
        }]);
      }
    },
  });
  const resC = await rigC.engine.run(Goals.within({ x: 3.5, y: 66, z: 0.5 }, 0.5), {
    mode: 'wilderness',
    maxBreak: 4,
    maxPlace: 4,
    timeoutMs: 4000,
  });
  assert.equal(zoneAddedC, true, 'test must trigger protection before pillar placement');
  assert.equal(resC.reached, false);
  assert.equal(resC.reason, 'zone_denied');
  assert.equal(rigC.digCalls.length, 0, 'must NOT dig inside newly protected zone');
  assert.equal(rigC.placeCalls.length, 0, 'must NOT place scaffold inside newly protected zone');
});
