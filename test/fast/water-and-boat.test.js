import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { EFFECT_CERTAINTY as FX, validatePlaybookParams } from '../../dist/contracts/index.js';
import {
  classifyUnderwaterBreathBlock,
  executeBoatCrossing,
  isBoatEntity,
  isBoatItem,
  isMagmaColumnHazard,
  planBoatCrossing,
  planUnderwaterStagedRoute,
} from '../../dist/body/navigation/water-and-boat.js';
import { planBreathEscape } from '../../dist/body/reflex/breath-plan.js';
import { OwnerRegistry } from '../../dist/policy/owner-registry.js';
import { validateProfile } from '../../dist/daemon/profile-store.js';
import { OwnerChatController } from '../../dist/daemon/owner-chat.js';
import { MemoryStore } from '../../dist/daemon/memory-store.js';
import { loadPlaybookRuntime } from '../../dist/runner/playbook-loader.js';

function makeWaterTerrain(blocks = new Map()) {
  const keyOf = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  const at = (p) => {
    const k = keyOf(p);
    if (blocks.has(k)) return blocks.get(k);
    if (p.y <= 59) return { name: 'stone', loaded: true, fenced: false, isWater: false, isWaterVolume: false, isLava: false, isHazard: false, isAir: false, isFullBlock: true, shapes: [[0, 0, 0, 1, 1, 1]] };
    if (p.y <= 63) return { name: 'water', loaded: true, fenced: false, isWater: true, isWaterVolume: true, isLava: false, isHazard: false, isAir: false, isFullBlock: false, shapes: [], properties: { level: 0 } };
    return { name: 'air', loaded: true, fenced: false, isWater: false, isWaterVolume: false, isLava: false, isHazard: false, isAir: true, isFullBlock: false, shapes: [] };
  };
  return {
    at,
    cached() { return this; },
    waterSurface(p) { return at(p).isWaterVolume ? Math.floor(p.y) + 8 / 9 : null; },
    surfaceAt(p) {
      const below = at({ x: p.x, y: p.y - 1, z: p.z });
      return below.isFullBlock && !at(p).shapes?.length ? Math.floor(p.y) : null;
    },
    breathable(eye) {
      const b = at(eye);
      return !b.isWaterVolume && !b.isFullBlock;
    },
    hasBodyClearance(p) {
      return !at(p).shapes?.length && !at({ x: p.x, y: p.y + 1, z: p.z }).shapes?.length;
    },
    bodyBoxAt(center, w = 0.6, h = 1.8) {
      return { minX: center.x - w / 2, maxX: center.x + w / 2, minY: center.y, maxY: center.y + h, minZ: center.z - w / 2, maxZ: center.z + w / 2 };
    },
    transitionBoxes() { return []; },
    obstacles() { return []; },
  };
}

test('underwater doors, bubble columns, and magma sneak detection work in water-and-boat and breath-plan', () => {
  assert.deepEqual(classifyUnderwaterBreathBlock({ name: 'oak_door', loaded: true, properties: {} }), { kind: 'underwater_door', dragDown: false, requiresSneak: false });
  assert.equal(classifyUnderwaterBreathBlock({ name: 'oak_door', loaded: true, properties: { waterlogged: true } }), null);
  assert.deepEqual(classifyUnderwaterBreathBlock({ name: 'bubble_column', loaded: true, properties: { drag: true } }), { kind: 'bubble_column', dragDown: true, requiresSneak: true });
  assert.deepEqual(classifyUnderwaterBreathBlock({ name: 'bubble_column', loaded: true, properties: { drag: false } }), { kind: 'bubble_column', dragDown: false, requiresSneak: false });

  // Flooded stone chamber with an underwater door and a magma bubble column
  const blocks = new Map();
  const k = (x, y, z) => `${x},${y},${z}`;
  // Ceiling at y=64 (trapping bot underwater so surface isn't reachable)
  for (let x = -4; x <= 6; x++) {
    for (let z = -4; z <= 4; z++) {
      blocks.set(k(x, 64, z), { name: 'stone', loaded: true, fenced: false, isWater: false, isWaterVolume: false, isLava: false, isHazard: false, isAir: false, isFullBlock: true, shapes: [[0, 0, 0, 1, 1, 1]] });
    }
  }
  blocks.set(k(2, 60, 0), { name: 'oak_door', loaded: true, fenced: false, isWater: false, isWaterVolume: true, isLava: false, isHazard: false, isAir: false, isFullBlock: false, shapes: [], properties: {} });
  blocks.set(k(3, 59, 0), { name: 'magma_block', loaded: true, fenced: false, isWater: false, isWaterVolume: false, isLava: false, isHazard: false, isAir: false, isFullBlock: true, shapes: [[0, 0, 0, 1, 1, 1]] });
  blocks.set(k(3, 60, 0), { name: 'bubble_column', loaded: true, fenced: false, isWater: true, isWaterVolume: true, isLava: false, isHazard: false, isAir: false, isFullBlock: false, shapes: [], properties: { drag: true } });

  const terrain = makeWaterTerrain(blocks);
  assert.equal(isMagmaColumnHazard(terrain, { x: 3, y: 60, z: 0 }), true);
  assert.equal(isMagmaColumnHazard(terrain, { x: 2, y: 60, z: 0 }), false);

  const escape = planBreathEscape(terrain, {
    feet: { x: 0.5, y: 60, z: 0.5 },
    eye: { x: 0.5, y: 61.62, z: 0.5 },
    oxygenLevel: 6,
    airSupply: 90,
  }, { safeOnly: true });
  assert.ok(escape.candidates.some((c) => c.category === 'underwater_door'));
  const magmaBubble = escape.candidates.find((c) => c.category === 'bubble_column');
  assert.ok(magmaBubble);
  assert.equal(magmaBubble.requiresSneak, true);

  // Staged long-distance underwater route plans ascend -> intermediate breath stops -> final dive
  const openOcean = makeWaterTerrain();
  const staged = planUnderwaterStagedRoute(openOcean, { x: 0, y: 60, z: 0 }, { x: 32, y: 60, z: 0 }, { airSupply: 240 });
  assert.equal(staged.ok, true);
  assert.equal(staged.stages[0].phase, 'ascend_to_surface');
  assert.ok(staged.stages.some((s) => s.phase === 'breath_stop' || s.phase === 'surface_swim_sprint'));
  assert.equal(staged.stages.at(-1).phase, 'dive');
});

test('boat crossing planner, executeBoatCrossing controller, and travel(mode:boat|swim) verify full lifecycle', async () => {
  assert.equal(isBoatItem('oak_boat'), true);
  assert.equal(isBoatItem('bamboo_chest_raft'), true);
  assert.equal(isBoatItem('stick'), false);
  assert.equal(isBoatEntity({ name: 'boat' }), true);

  const ocean = makeWaterTerrain();
  const plan = planBoatCrossing(ocean, { x: 0, y: 63, z: 0 }, { x: 20, y: 63, z: 0 }, { inventory: { oak_boat: 1 } });
  assert.equal(plan.recommended, true);
  assert.equal(plan.boatItem, 'oak_boat');

  // Full closed-loop boat sequence: place -> verify spawn -> board -> verify vehicle -> row -> dismount -> break & recover -> verify inventory gain
  let pos = { x: 0, y: 63, z: 0 };
  let boatsInBag = 1;
  let boatSpawned = false;
  let inVehicle = false;
  const actions = [];
  const mc = {
    async observe() {
      return {
        pos: { ...pos },
        health: 20,
        food: 20,
        emptySlots: 20,
        inVehicle,
        vehicle: inVehicle ? { id: 99, name: 'boat' } : null,
        inventory: boatsInBag > 0 ? { oak_boat: boatsInBag } : {},
        equipment: {},
      };
    },
    async find({ kind }) {
      if (kind === 'entities' && boatSpawned) return [{ id: 99, name: 'boat', pos: { ...pos } }];
      return [];
    },
    async equip({ item }) {
      actions.push(`equip:${item}`);
      return { status: 'ok', item, equipped: true, effects: FX.CONFIRMED };
    },
    async use({ via }) {
      actions.push(`use:${via}`);
      if (via === 'block') { boatsInBag -= 1; boatSpawned = true; return { status: 'ok', effects: FX.CONFIRMED }; }
      if (via === 'entity') { inVehicle = true; return { status: 'ok', effects: FX.CONFIRMED }; }
      return { status: 'ok', effects: FX.CONFIRMED };
    },
    async look() { return { status: 'ok', effects: FX.CONFIRMED }; },
    async control({ action }) {
      actions.push(`control:${action}`);
      if (action === 'forward') pos.x += 5;
      if (action === 'dismount') inVehicle = false;
      return { status: 'ok', effects: FX.CONFIRMED };
    },
    async attack({ entityId }) {
      actions.push(`attack:${entityId}`);
      boatSpawned = false;
      boatsInBag += 1;
      return { status: 'ok', hits: 1, confirmedHits: 1, killed: true, effects: FX.CONFIRMED };
    },
    async wait() { return { status: 'ok', effects: FX.CONFIRMED }; },
  };

  const res = await executeBoatCrossing(mc, { to: { x: 15, y: 63, z: 0 }, range: 3, recoverBoat: true });
  assert.equal(res.status, 'ok');
  assert.equal(res.reached, true);
  assert.equal(res.boatRecovered, true);
  assert.equal(res.effects, FX.CONFIRMED);
  assert.equal(boatsInBag, 1);
  assert.ok(actions.includes('equip:oak_boat'));
  assert.ok(actions.includes('use:block'));
  assert.ok(actions.includes('use:entity'));
  assert.ok(actions.includes('control:dismount'));
  assert.ok(actions.includes('attack:99'));

  // Validate travel contract + ShadowRealm travel(mode: 'boat')
  const validBoat = validatePlaybookParams('travel', { mode: 'boat', to: { x: 15, y: 63, z: 0 }, recoverBoat: true });
  assert.equal(validBoat.mode, 'boat');
  pos = { x: 0, y: 63, z: 0 };
  boatSpawned = false;
  inVehicle = false;
  boatsInBag = 1;
  const rt = loadPlaybookRuntime({ overrideDir: null, playbook: 'travel' });
  const vmLib = runInNewContext(rt.preloadCode);
  const travelRes = await vmLib.run('travel', { mode: 'boat', to: { x: 15, y: 63, z: 0 }, recoverBoat: true }, { mc });
  assert.equal(travelRes.status, 'ok', JSON.stringify(travelRes));
  assert.equal(travelRes.boatRecovered, true);
});

test('B3 tiered trust (owner/friend/stranger), 8-entry deduped social buffer, and commitment evidence verification', () => {
  // 1. Profile backward compatibility + friends list
  const legacy = validateProfile('local', { owners: ['ZSHqwert'] });
  assert.deepEqual(legacy.friends, []);
  const withFriends = validateProfile('coop', { owners: ['ZSHqwert'], friends: ['Alice', { name: 'Bob' }] });
  assert.deepEqual(withFriends.friends, ['Alice', { name: 'Bob' }]);

  const registry = new OwnerRegistry({ owners: withFriends.owners, friends: withFriends.friends });
  assert.equal(registry.getRole({ name: 'ZSHqwert' }), 'owner');
  assert.equal(registry.getRole({ name: 'Alice' }), 'friend');
  assert.equal(registry.getRole({ name: 'Bob' }), 'friend');
  assert.equal(registry.getRole({ name: 'RandomGuy' }), 'stranger');
  assert.equal(registry.canMutateHostConfigFromChat(), false);

  // 2. Social chat turn-taking, 8-entry dedup buffer, stranger decline, friend commitment + evidence fulfillment
  let now = 50_000;
  let invSeq = 1;
  let ironCount = 8;
  const sentLines = [];
  const memoryStore = new MemoryStore({ clock: () => now });
  const chat = new OwnerChatController({
    getBody: () => ({
      chat: (line) => { sentLines.push(line); },
      slotSnapshot: () => ({
        stale: false,
        epoch: 1,
        inventorySeq: invSeq,
        slots: Array.from({ length: 46 }, (_, i) => (i === 9 && ironCount > 0 ? { name: 'iron_ingot', count: ironCount } : null)),
      }),
      snapshot: () => ({ nearby: [] }),
    }),
    getState: () => 'ready',
    getEpoch: () => 1,
    getProfileMeta: () => ({ username: 'GeminiOVO' }),
    getMemoryStore: () => memoryStore,
    getWorldKey: () => 'coop',
    ambientChat: true,
    clock: () => now,
  });

  // Prime initial inventory snapshot
  chat.handleInventory();

  // Stranger asks for items -> politely declined, zero commitments recorded
  const s1 = chat.handleSocialChat({ name: 'RandomGuy', text: '给我 4 个铁锭' }, { role: 'stranger', onlinePlayers: 2 });
  assert.equal(s1.decision, 'decline_stranger');
  assert.equal(s1.commitment, null);
  assert.equal(s1.sent, true);
  assert.equal(memoryStore.listCommitments('coop').length, 0);

  // Duplicate message within 10s is deduplicated
  const s1Dup = chat.handleSocialChat({ name: 'RandomGuy', text: '给我 4 个铁锭' }, { role: 'stranger', onlinePlayers: 2 });
  assert.equal(s1Dup.deduplicated, true);

  // 3+ player public chatter not addressed to bot -> observe_only (no spam)
  now += 25_000;
  const sGroup = chat.handleSocialChat({ name: 'Alice', text: '今天天气不错啊大家' }, { role: 'friend', channel: 'public', onlinePlayers: 5 });
  assert.equal(sGroup.decision, 'observe_only');
  assert.equal(sGroup.sent, false);

  // Friend asks for 4 iron ingots -> reported to brain only (non-owner chat must not write MemoryStore directly)
  now += 25_000;
  const sFriend = chat.handleSocialChat({ name: 'Alice', text: '帮我带点 4 个铁锭' }, { role: 'friend', channel: 'whisper', onlinePlayers: 5 });
  assert.equal(sFriend.decision, 'commitment_requested');
  assert.equal(sFriend.commitment, null);
  assert.equal(sFriend.commitmentRequest?.item, 'iron_ingot');
  assert.equal(sFriend.commitmentRequest?.count, 4);
  assert.equal(memoryStore.listCommitments('coop', { status: 'open' }).length, 0);

  // Brain explicitly records commitment via MemoryStore
  memoryStore.addCommitment('coop', { player: 'Alice', role: 'friend', kind: 'deliver', item: 'iron_ingot', count: 4 });
  assert.equal(memoryStore.listCommitments('coop', { status: 'open' }).length, 1);

  // Unrelated inventory decrease alone does NOT fulfill the commitment
  now += 25_000;
  invSeq++;
  ironCount = 3;
  chat.handleInventory();
  assert.equal(memoryStore.listCommitments('coop', { status: 'open' }).length, 1);

  // Confirmed drop receipt targeting Alice fulfills the commitment with real evidence
  now += 25_000;
  const fulfilledDrop = chat.verifyCommitmentsFromDropReceipt({
    toPlayer: 'Alice',
    item: 'iron_ingot',
    count: 4,
    status: 'ok',
    effects: 'confirmed',
  }, now);
  assert.equal(fulfilledDrop.length, 1);
  assert.equal(memoryStore.listCommitments('coop', { status: 'open' }).length, 0);
  const doneList = memoryStore.listCommitments('coop', { status: 'fulfilled' });
  assert.equal(doneList.length, 1);
  assert.deepEqual(doneList[0].evidence?.inventory_delta, { iron_ingot: -4 });

  // Confirmed container write into the designated target chest fulfills Bob's commitment (passive snapshots do not)
  now += 25_000;
  memoryStore.addCommitment('coop', { player: 'Bob', role: 'friend', kind: 'deliver', item: 'coal', count: 6, targetPos: { x: 1, y: 64, z: 1 } });
  chat.verifyCommitmentsFromContainerSnapshot({ containerKey: 'overworld|1,64,1', items: [{ name: 'coal', count: 2 }] }, now);
  assert.equal(memoryStore.listCommitments('coop', { status: 'open' }).length, 1);
  const passiveBox = chat.verifyCommitmentsFromContainerSnapshot({ containerKey: 'overworld|1,64,1', items: [{ name: 'coal', count: 8 }] }, now + 500);
  assert.equal(passiveBox.length, 0);
  assert.equal(memoryStore.listCommitments('coop', { status: 'open' }).length, 1);
  const fulfilledBox = chat.verifyCommitmentsFromContainerReceipt({
    containerKey: 'overworld|1,64,1',
    pos: { x: 1, y: 64, z: 1 },
    deltaByItem: { coal: 6 },
    confirmedWrite: true,
  }, now + 1000);
  assert.equal(fulfilledBox.length, 1);
  assert.deepEqual(fulfilledBox[0].evidence?.container_delta, { coal: 6 });

  // Buffer stays bounded at <= 8 entries
  for (let i = 0; i < 12; i++) {
    now += 100;
    chat.handleSocialChat({ name: `Player${i}`, text: `hello ${i}` }, { role: 'stranger', onlinePlayers: 5, allowReply: false });
  }
  assert.equal(chat.getSocialBuffer().length, 8);
});
