import test from 'node:test';
import assert from 'node:assert/strict';
import { SCRIPT_CAPABILITIES } from '../../dist/contracts/index.js';
import { planDiscardCorridor } from '../../dist/body/inventory/capacity.js';
import { PLAYBOOK_MODULES, createHelpers } from '../../dist/runner/playbooks/index.js';

const gatherPlaybook = PLAYBOOK_MODULES.gather;
const transferPlaybook = PLAYBOOK_MODULES.transfer;
const travelPlaybook = PLAYBOOK_MODULES.travel;

const CAP_MAP = new Map(SCRIPT_CAPABILITIES.map((c) => [c.id.replace(/^mc\./, ''), c]));

function validateMcCall(method, opts) {
  const cap = CAP_MAP.get(method);
  assert.ok(cap, `mc.${method} is not a legal primitive`);
  return cap.validate(opts ?? {});
}

function installGlobalPlaybookHelpers() {
  return () => {};
}

function encodeBox(min, max, blockAt) {
  const palette = [];
  const palIdx = new Map();
  const rle = [];
  const intern = (name) => {
    if (!palIdx.has(name)) {
      palIdx.set(name, palette.length);
      palette.push(name);
    }
    return palIdx.get(name);
  };
  for (let y = min.y; y <= max.y; y++) {
    for (let z = min.z; z <= max.z; z++) {
      for (let x = min.x; x <= max.x; x++) {
        const idx = intern(blockAt(x, y, z) ?? 'stone');
        if (rle.length > 0 && rle[rle.length - 1][0] === idx) rle[rle.length - 1][1]++;
        else rle.push([idx, 1]);
      }
    }
  }
  return {
    min: { ...min },
    max: { ...max },
    size: { x: max.x - min.x + 1, y: max.y - min.y + 1, z: max.z - min.z + 1 },
    complete: true,
    palette,
    rle,
  };
}

function makeTerrainView(blockAt) {
  const AIR = new Set(['air', 'cave_air', 'void_air']);
  const WATER = new Set(['water', 'flowing_water']);
  const HAZARD = new Set(['lava', 'flowing_lava', 'fire', 'soul_fire']);
  return {
    at(p) {
      const name = blockAt(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)) ?? 'stone';
      const isAir = AIR.has(name);
      const isWater = WATER.has(name);
      const isHazard = HAZARD.has(name);
      return {
        name,
        loaded: true,
        fenced: false,
        isAir,
        isWater,
        isHazard,
        isSolid: !isAir && !isWater && !isHazard,
        isPassable: isAir || isWater,
        isFluid: isWater || isHazard,
      };
    },
  };
}

test('Part4 #13 | gather.js wall-occluded peeling builds full decodeBox grid and runs real findReachableAir + findPeelChain without TypeError', async (t) => {
  const restore = installGlobalPlaybookHelpers();
  t.after(restore);

  // World layout: bot stands in 1x2 tunnel at (0, 64..65, 0).
  // Two stone blocks at (1, 64, 0) and (2, 64, 0) occlude iron_ore at (3, 64, 0).
  const world = new Map([
    ['0,64,0', 'air'],
    ['0,65,0', 'air'],
    ['1,64,0', 'stone'],
    ['2,64,0', 'stone'],
    ['3,64,0', 'iron_ore'],
  ]);
  const blockAt = (x, y, z) => world.get(`${x},${y},${z}`) ?? 'stone';

  const inventory = { stone_pickaxe: 1, raw_iron: 0 };
  const observedBoxes = [];
  const dugOrder = [];

  const mc = {
    async observe(opts = {}) {
      validateMcCall('observe', opts);
      if (opts.what === 'state') {
        return {
          pos: { x: 0.5, y: 64, z: 0.5 },
          yaw: 0,
          emptySlots: 20,
          inventory: { ...inventory },
          heldItem: 'stone_pickaxe',
        };
      }
      if (opts.what === 'window') {
        return {
          playerSlots: [{ slot: 36, name: 'stone_pickaxe', count: 1, maxDurability: 131, durabilityUsed: 0 }],
        };
      }
      if (opts.what === 'box') {
        observedBoxes.push({ min: opts.min, max: opts.max });
        return encodeBox(opts.min, opts.max, blockAt);
      }
      if (opts.what === 'blocks') {
        return {
          blocks: (opts.positions ?? []).map((p) => ({
            pos: p,
            state: 'known',
            block: blockAt(p.x, p.y, p.z),
          })),
        };
      }
      throw new Error(`Unexpected observe: ${JSON.stringify(opts)}`);
    },
    async find(opts) {
      validateMcCall('find', opts);
      if (opts.kind === 'blocks') {
        if (world.get('3,64,0') === 'iron_ore') {
          return [{ pos: { x: 3, y: 64, z: 0 }, name: 'iron_ore', block: 'iron_ore', dist: 2.5 }];
        }
        return [];
      }
      if (opts.kind === 'drops') return [];
      return [];
    },
    async equip(opts) {
      validateMcCall('equip', opts);
      return { status: 'ok', equipped: true, item: opts.item, effects: 'confirmed' };
    },
    async move(opts) {
      validateMcCall('move', opts);
      return {
        status: 'ok',
        reached: true,
        pos: { x: 0.5, y: 64, z: 0.5 },
        coveredIds: ['3,64,0'],
        effects: 'confirmed',
      };
    },
    async dig(opts) {
      validateMcCall('dig', opts);
      const key = `${opts.pos.x},${opts.pos.y},${opts.pos.z}`;
      const cur = blockAt(opts.pos.x, opts.pos.y, opts.pos.z);
      // Ore at (3,64,0) stays occluded until both (1,64,0) and (2,64,0) are air.
      if (key === '3,64,0' && (blockAt(1, 64, 0) !== 'air' || blockAt(2, 64, 0) !== 'air')) {
        return {
          status: 'blocked',
          dispatch: 'notSent',
          reason: 'occluded',
          effects: 'confirmed',
          occluderPos: { x: 1, y: 64, z: 0 },
        };
      }
      dugOrder.push({ key, block: cur });
      world.set(key, 'air');
      if (cur === 'iron_ore') inventory.raw_iron += 1;
      return { status: 'ok', dispatch: 'sent', dug: true, broken: true, block: cur, pos: opts.pos, effects: 'confirmed' };
    },
    async say() { return { status: 'ok' }; },
  };

  const helpers = createHelpers(mc, {});
  const res = await gatherPlaybook.run(
    { item: 'raw_iron', count: 1, collectDrops: false, silent: true, maxBreakBudget: 10 },
    { mc, helpers, runtimeCtx: {} },
  );

  assert.equal(res.status, 'ok', `Expected gather to peel occluded ore cleanly, got ${JSON.stringify(res)}`);
  assert.ok(observedBoxes.length >= 1, 'Expected mc.observe({ what: "box" }) to build full peel grid');
  assert.deepEqual(
    dugOrder,
    [
      { key: '1,64,0', block: 'stone' },
      { key: '2,64,0', block: 'stone' },
      { key: '3,64,0', block: 'iron_ore' },
    ],
    'Expected 2-block peel chain front-to-back followed by target ore',
  );
});

test('Part4 #16 | transfer.js tryTunnelSealDrop uses maxBreakBudget/maxPlaceBudget, horizontal rock pocket only, strict known neighbors, contract-legal dig/drop/equip/use, and propagates unknown', async (t) => {
  const restore = installGlobalPlaybookHelpers();
  t.after(restore);

  // Narrow 1x2 sealed dead-end at (0, 64..65, 0).
  // +X direction has an UNLOADED neighbor -> must be rejected.
  // -X direction has LAVA adjacent -> must be rejected.
  // +Z direction has solid known stone wall with all known safe neighbors -> MUST be chosen.
  // Underfoot (0, 63, 0) and (0, 62, 0) are solid stone -> MUST NEVER be dug!
  const world = new Map([
    ['0,64,0', 'air'],
    ['0,65,0', 'air'],
  ]);
  const blockAt = (x, y, z) => world.get(`${x},${y},${z}`) ?? 'stone';
  const blockState = (x, y, z) => {
    if (x === 2 && y === 66 && z === 0) return { state: 'unloaded', block: 'unloaded' };
    if (x === -2 && y === 65 && z === 1) return { state: 'known', block: 'lava' };
    if (x === 0 && y === 65 && z === -2) return { state: 'known', block: 'water' };
    return { state: 'known', block: blockAt(x, y, z) };
  };

  let emptySlots = 0;
  const inventory = { cobblestone: 64, dirt: 64, iron_pickaxe: 1 };
  const calls = [];
  let dropAttempts = 0;

  const mc = {
    // Deliberately NO mc.place — only the 13 legal primitives exist!
    async observe(opts = {}) {
      validateMcCall('observe', opts);
      if (opts.what === 'state') {
        return {
          pos: { x: 0.5, y: 64, z: 0.5 },
          yaw: 0,
          emptySlots,
          inventory: { ...inventory },
        };
      }
      if (opts.what === 'blocks') {
        return {
          blocks: (opts.positions ?? []).map((p) => {
            const st = blockState(p.x, p.y, p.z);
            return { pos: p, state: st.state, block: st.block };
          }),
        };
      }
      throw new Error(`Unexpected observe: ${JSON.stringify(opts)}`);
    },
    async dig(opts) {
      const validated = validateMcCall('dig', opts);
      calls.push({ op: 'dig', opts: validated });
      assert.ok(opts.pos.y >= 64, `Must never dig underfoot pocket: ${JSON.stringify(opts.pos)}`);
      world.set(`${opts.pos.x},${opts.pos.y},${opts.pos.z}`, 'air');
      return { status: 'ok', dispatch: 'sent', dug: true, broken: true, block: 'stone', pos: opts.pos, effects: 'confirmed' };
    },
    async drop(opts) {
      const validated = validateMcCall('drop', opts);
      calls.push({ op: 'drop', opts: validated });
      dropAttempts++;
      if (dropAttempts === 1) {
        return { status: 'blocked', dispatch: 'notSent', reason: 'no_step_away_exit', effects: 'confirmed' };
      }
      // Verify corridor planner actually picks the dug +Z pocket when avoidHeading points opposite (-Z).
      const terrain = makeTerrainView(blockAt);
      const corridor = planDiscardCorridor(terrain, { x: 0.5, y: 64, z: 0.5 }, {
        avoidHeading: validated.avoidHeading,
        requireStepAway: validated.stepAway === true,
      });
      assert.ok(corridor, 'Expected dug eye-level wall pocket to form a valid discard corridor');
      assert.deepEqual(corridor.throwDir, { dx: 0, dz: 1 }, 'Expected throw corridor to aim straight into dug +Z pocket');
      assert.equal(validated.stepAway, false, 'Tunnel seal drop must pass stepAway: false');
      inventory.dirt = 0;
      emptySlots = 1;
      return { status: 'ok', dispatch: 'sent', item: 'dirt', count: 64, effects: 'confirmed' };
    },
    async equip(opts) {
      const validated = validateMcCall('equip', opts);
      calls.push({ op: 'equip', opts: validated });
      return { status: 'ok', dispatch: 'sent', equipped: true, item: validated.item, effects: 'confirmed' };
    },
    async use(opts) {
      const validated = validateMcCall('use', opts);
      calls.push({ op: 'use', opts: validated });
      assert.equal(validated.via, 'block');
      assert.equal(validated.want?.block, validated.held);
      world.set(`${validated.aim.pos.x},${validated.aim.pos.y},${validated.aim.pos.z}`, validated.held);
      return { status: 'ok', dispatch: 'sent', confirmed: true, effects: 'confirmed' };
    },
    async say() { return { status: 'ok' }; },
  };

  const helpers = createHelpers(mc, {});
  const res = await transferPlaybook.run(
    { mode: 'make_room', minEmptySlots: 1, silent: true },
    {
      mc,
      helpers,
      runtimeCtx: {
        mission: {
          isRecovery: true,
          playbook: 'gather',
          params: { route: 'wilderness', maxBreakBudget: 10, maxPlaceBudget: 2, minEmptySlots: 1 },
        },
      },
    },
  );

  assert.equal(res.status, 'ok', `Expected tunnel seal make_room to succeed, got ${JSON.stringify(res)}`);
  assert.equal(res.effects, 'confirmed');
  const digs = calls.filter((c) => c.op === 'dig');
  assert.equal(digs.length, 2, 'Expected exactly 2 horizontal wall blocks dug');
  assert.deepEqual(digs.map((c) => c.opts.pos), [
    { x: 0, y: 65, z: 1 },
    { x: 0, y: 65, z: 2 },
  ]);
  const equips = calls.filter((c) => c.op === 'equip');
  const uses = calls.filter((c) => c.op === 'use');
  assert.equal(equips.length, 1, 'Expected mc.equip before sealing outer cell');
  assert.equal(uses.length, 1, 'Expected mc.use({ via: "block" }) to seal outer cell');
  assert.deepEqual(uses[0].opts.aim.pos, { x: 0, y: 65, z: 1 });
  assert.equal(blockAt(0, 65, 1), 'cobblestone', 'Outer pocket cell must be sealed');
});

test('Part4 #16b | transfer.js tryTunnelSealDrop propagates effects="unknown" from dig or seal without masking', async (t) => {
  const restore = installGlobalPlaybookHelpers();
  t.after(restore);

  const mc = {
    async observe(opts = {}) {
      validateMcCall('observe', opts);
      if (opts.what === 'state') {
        return { pos: { x: 0.5, y: 64, z: 0.5 }, yaw: 0, emptySlots: 0, inventory: { cobblestone: 64, dirt: 64 } };
      }
      return { blocks: (opts.positions ?? []).map((p) => ({ pos: p, state: 'known', block: 'stone' })) };
    },
    async dig(opts) {
      validateMcCall('dig', opts);
      return { status: 'unconfirmed', dispatch: 'inDoubt', effects: 'unknown', reason: 'dig_timeout' };
    },
    async drop(opts) {
      validateMcCall('drop', opts);
      return { status: 'blocked', dispatch: 'notSent', reason: 'no_step_away_exit', effects: 'confirmed' };
    },
    async equip(opts) { validateMcCall('equip', opts); return { status: 'ok', effects: 'confirmed' }; },
    async use(opts) { validateMcCall('use', opts); return { status: 'ok', effects: 'confirmed' }; },
    async say() { return { status: 'ok' }; },
  };

  const helpers = createHelpers(mc, {});
  const res = await transferPlaybook.run(
    { mode: 'make_room', minEmptySlots: 1, silent: true },
    {
      mc,
      helpers,
      runtimeCtx: {
        mission: {
          isRecovery: true,
          playbook: 'gather',
          params: { route: 'wilderness', maxBreakBudget: 4, maxPlaceBudget: 1, minEmptySlots: 1 },
        },
      },
    },
  );
  assert.equal(res.status, 'escalate');
  assert.equal(res.effects, 'unknown');
});

test('Part4 #23 | travel.js swim mode advances linearly by <= legSpan, forwards & enforces edit budgets, and accumulates editsUsed', async (t) => {
  const restore = installGlobalPlaybookHelpers();
  t.after(restore);

  // Case 1: wilderness swim 36m with segmentDist=12, maxBreak=5, maxPlace=3
  let curPos = { x: 0, y: 62, z: 0 };
  const moveCalls = [];
  const mcWild = {
    async observe(opts = {}) {
      validateMcCall('observe', opts);
      return { pos: { ...curPos }, oxygen: 20, inventory: {} };
    },
    async move(opts) {
      const validated = validateMcCall('move', opts);
      moveCalls.push(validated);
      const stepDist = Math.hypot(validated.to.x - curPos.x, validated.to.y - curPos.y, validated.to.z - curPos.z);
      assert.ok(stepDist <= 12.01, `Swim leg exceeded legSpan=12: moved from ${JSON.stringify(curPos)} to ${JSON.stringify(validated.to)} (dist=${stepDist})`);
      curPos = { ...validated.to };
      return { status: 'ok', reached: true, pos: { ...curPos }, edits: { broken: 1, placed: 1 }, effects: 'confirmed' };
    },
    async wait() { return { status: 'ok' }; },
  };

  const resWild = await travelPlaybook.run(
    { mode: 'swim', to: { x: 36, y: 62, z: 0 }, segmentDist: 12, route: 'wilderness', maxBreak: 5, maxPlace: 3 },
    { mc: mcWild, helpers: createHelpers(mcWild, {}) },
  );

  assert.equal(resWild.status, 'ok');
  assert.deepEqual(moveCalls.map((c) => c.to), [
    { x: 12, y: 62, z: 0 },
    { x: 24, y: 62, z: 0 },
    { x: 36, y: 62, z: 0 },
  ], 'Expected linear 12m swim waypoints instead of exponential overshoot');
  assert.deepEqual(moveCalls.map((c) => [c.maxBreak, c.maxPlace]), [
    [5, 3],
    [4, 2],
    [3, 1],
  ], 'Expected remaining edit budget to be forwarded and decremented each leg');
  assert.deepEqual(resWild.edits, { broken: 3, placed: 3 }, 'Expected editsUsed to accumulate across swim legs');

  // Case 2: route='safe' strictly enforces maxBreak=0, maxPlace=0 even when params supply positive budgets
  let safePos = { x: 0, y: 62, z: 0 };
  const safeCalls = [];
  const mcSafe = {
    async observe(opts = {}) {
      validateMcCall('observe', opts);
      return { pos: { ...safePos }, oxygen: 20, inventory: {} };
    },
    async move(opts) {
      const validated = validateMcCall('move', opts);
      safeCalls.push(validated);
      safePos = { ...validated.to };
      return { status: 'ok', reached: true, pos: { ...safePos }, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
    },
    async wait() { return { status: 'ok' }; },
  };

  const resSafe = await travelPlaybook.run(
    { mode: 'swim', to: { x: 24, y: 62, z: 0 }, segmentDist: 12, route: 'safe', maxBreak: 10, maxPlace: 10 },
    { mc: mcSafe, helpers: createHelpers(mcSafe, {}) },
  );

  assert.equal(resSafe.status, 'ok');
  assert.equal(safeCalls.length, 2);
  for (const call of safeCalls) {
    assert.equal(call.route, 'safe');
    assert.equal(call.maxBreak, 0, 'route="safe" must force maxBreak=0');
    assert.equal(call.maxPlace, 0, 'route="safe" must force maxPlace=0');
  }
});
