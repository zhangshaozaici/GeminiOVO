import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import {
  ChildProcessEngine,
  ScriptRunner,
} from '../../dist/runner/index.js';
import {
  BUILTIN_PLAYBOOK_IDS,
  compileSingleFileEsm,
  loadPlaybookRuntime,
  validatePlaybookId,
} from '../../dist/runner/playbook-loader.js';
import {
  PLAYBOOK_MODULES,
  createHelpers,
  decodeBox,
  findPeelChain,
  findReachableAir,
  isSafeToBreak,
} from '../../dist/runner/playbooks/index.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import {
  EFFECT_CERTAINTY as FX,
  KNOWN_SMELT_OUTPUTS,
  SMELT_OUTPUT_FOR_INPUT,
  expectedSmeltOutputFor,
  normalizeRunScriptInvocation,
  validateCapabilityArgs,
} from '../../dist/contracts/index.js';

function makeBodyCtx(body) {
  const ac = new AbortController();
  return {
    epoch: body.epoch,
    jobId: 'pb-test',
    signal: ac.signal,
    guard() {},
  };
}

function makeFakeDispatch(body) {
  const ctx = makeBodyCtx(body);
  return async (id, args) => {
    if (id === 'mc.say') return { status: 'ok', sent: true, text: args.text, effects: FX.CONFIRMED };
    return await body.execute(id, args, ctx);
  };
}

const coordKey = ({ x, y, z }) => `${x},${y},${z}`;
const workReached = (work, pos) => ({ status: 'ok', reached: true, pos, coveredIds: work.targets.map(coordKey), effects: 'confirmed' });
const knownBlocks = (positions, blockAt) => ({ blocks: positions.map((pos) => ({ pos, state: 'known', block: blockAt(pos) })) });

test('helpers: decodeBox matches WorldQuery RLE order, isSafeToBreak enforces hazards, and findPeelChain peels buried veins front-to-back', () => {
  const body = new FakeBodyAdapter({ position: { x: 0.5, y: 64, z: 0.5 } });
  body.connect('local', 1);
  // Build a 5x4x5 volume around (0..4, 63..66, 0..4)
  for (let y = 63; y <= 66; y++) {
    for (let z = 0; z <= 4; z++) {
      for (let x = 0; x <= 4; x++) {
        body.setBlock({ x, y, z }, y === 63 ? 'stone' : 'air');
      }
    }
  }
  // Stone wall at x=2, buried iron_ore behind two stone layers at (4, 64, 2)
  body.setBlock({ x: 2, y: 64, z: 2 }, 'stone');
  body.setBlock({ x: 2, y: 65, z: 2 }, 'stone');
  body.setBlock({ x: 3, y: 64, z: 2 }, 'stone');
  body.setBlock({ x: 3, y: 65, z: 2 }, 'stone');
  body.setBlock({ x: 4, y: 64, z: 2 }, 'iron_ore');
  // Surround (4, 64, 2) on far sides so shortest peel must go through x=2 -> x=3 -> x=4
  body.setBlock({ x: 4, y: 64, z: 1 }, 'bedrock');
  body.setBlock({ x: 4, y: 64, z: 3 }, 'bedrock');
  body.setBlock({ x: 4, y: 65, z: 2 }, 'bedrock');
  body.setBlock({ x: 3, y: 64, z: 1 }, 'bedrock');
  body.setBlock({ x: 3, y: 64, z: 3 }, 'bedrock');
  body.setBlock({ x: 3, y: 65, z: 1 }, 'bedrock');
  body.setBlock({ x: 3, y: 65, z: 3 }, 'bedrock');
  // Hazard cases: lava adjacent to (1,64,4), water above (0,64,4), water below (1,64,0), sand above (0,64,0)
  body.setBlock({ x: 1, y: 64, z: 4 }, 'coal_ore');
  body.setBlock({ x: 2, y: 64, z: 4 }, 'lava');
  body.setBlock({ x: 0, y: 64, z: 4 }, 'coal_ore');
  body.setBlock({ x: 0, y: 65, z: 4 }, 'water');
  body.setBlock({ x: 1, y: 64, z: 0 }, 'coal_ore');
  body.setBlock({ x: 1, y: 63, z: 0 }, 'water');
  body.setBlock({ x: 0, y: 64, z: 0 }, 'coal_ore');
  body.setBlock({ x: 0, y: 65, z: 0 }, 'sand');

  const box = body.observeBox({ min: { x: 0, y: 63, z: 0 }, max: { x: 4, y: 66, z: 4 } });
  const grid = decodeBox(box);

  assert.equal(grid.at(4, 64, 2), 'iron_ore');
  assert.equal(grid.at(2, 64, 2), 'stone');
  assert.equal(grid.at(0, 64, 2), 'air');
  assert.equal(isSafeToBreak(grid, 4, 64, 2), true);
  assert.equal(isSafeToBreak(grid, 1, 64, 4), false); // adjacent lava
  assert.equal(isSafeToBreak(grid, 0, 64, 4), false); // water above
  assert.equal(isSafeToBreak(grid, 1, 64, 0), true);  // water below only is breakable
  assert.equal(isSafeToBreak(grid, 0, 64, 0), false); // falling sand ceiling
  assert.equal(isSafeToBreak(grid, 4, 65, 2), false); // bedrock

  const air = findReachableAir(grid, { x: 0.5, y: 64, z: 2.5 });
  assert.equal(air.has('0,64,2'), true);
  assert.equal(air.has('1,64,2'), true);
  assert.equal(air.has('2,64,2'), false);

  const chain = findPeelChain(grid, { x: 0.5, y: 64, z: 2.5 }, air, 4, 64, 2);
  assert.deepEqual(chain, [
    { x: 2, y: 64, z: 2 },
    { x: 3, y: 64, z: 2 },
    { x: 4, y: 64, z: 2 },
  ]);
  assert.deepEqual(findPeelChain(grid, { x: 0.5, y: 64, z: 2.5 }, air, 1, 64, 4), []);

  const helpers = createHelpers(null);
  const bigReceipt = helpers.buildReceipt({
    status: 'escalate',
    playbook: 'gather',
    reason: 'x'.repeat(300),
    decision: ['a', 'b', 'c', 'd'],
    checkpoint: { huge: 'y'.repeat(300) },
  });
  assert.ok(JSON.stringify(bigReceipt).length <= 400);
});

test('playbook-loader: enforces strict allowlist, rejects cross-file imports & path traversal, and supports hot overrides on every job start', async (t) => {
  assert.throws(() => validatePlaybookId('../secret'), { code: 'BAD_ARGUMENT' });
  assert.throws(() => validatePlaybookId('gather.js'), { code: 'BAD_ARGUMENT' });
  assert.throws(() => validatePlaybookId('nonexistent'), { code: 'BAD_ARGUMENT' });
  assert.throws(() => compileSingleFileEsm("import fs from 'node:fs'; export async function run() {}", 'bad'), { code: 'BAD_ARGUMENT' });
  assert.throws(() => compileSingleFileEsm("export * from './other.js';", 'bad'), { code: 'BAD_ARGUMENT' });
  assert.throws(() => compileSingleFileEsm("const x = require('fs'); export async function run() {}", 'bad'), { code: 'BAD_ARGUMENT' });

  // Comment/string containing import/export must compile cleanly.
  const safeTransformed = compileSingleFileEsm(`
    // import 'node:fs'
    export const META = { id: 'survey', label: "export default 1" };
    export default async function custom(params) { return { custom: params.v ?? 1 }; }
  `, 'survey');
  assert.doesNotMatch(safeTransformed, /^\s*export\s/m);

  // Real hot-override round trip via ScriptRunner without restarting ChildProcessEngine.
  const dir = mkdtempSync(join(tmpdir(), 'gemini-ovo-pb-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(dir, { recursive: true });

  const engine = new ChildProcessEngine({ prewarm: true });
  const runner = new ScriptRunner({ engine, wallMs: 5000, overrideDir: dir });
  t.after(() => runner.close());

  writeFileSync(join(dir, 'survey.js'), `
    export const META = Object.freeze({ id: 'survey', version: 2 });
    export async function run(params) {
      return { status: 'ok', playbook: 'survey', tag: 'override-v1', input: params.q ?? null };
    }
  `, 'utf8');

  const r1 = await runner.run({ playbook: 'survey', params: { q: 'first' } }, () => ({}));
  assert.equal(r1.state, 'ok', JSON.stringify(r1.error));
  assert.equal(r1.returned.tag, 'override-v1');
  assert.equal(r1.returned.input, 'first');
  assert.deepEqual(r1.phases.overrides_applied, ['survey']);

  // Modify override file on disk and immediately run next job on same engine/runner.
  writeFileSync(join(dir, 'survey.js'), `
    export const META = Object.freeze({ id: 'survey', version: 3 });
    export default async function(params) {
      return { status: 'ok', playbook: 'survey', tag: 'override-v2', input: params.q ?? null };
    }
  `, 'utf8');

  const r2 = await runner.run({ playbook: 'survey', params: { q: 'second' } }, () => ({}));
  assert.equal(r2.state, 'ok', JSON.stringify(r2.error));
  assert.equal(r2.returned.tag, 'override-v2');
  assert.equal(r2.returned.input, 'second');

  const cleanRuntime = loadPlaybookRuntime({ overrideDir: null });
  assert.deepEqual(cleanRuntime.overridesApplied, []);
  assert.deepEqual(cleanRuntime.playbooks, BUILTIN_PLAYBOOK_IDS);
});

test('playbooks E2E over FakeBodyAdapter + ScriptRunner: survey & gather (buried vein peel + drop sweep + tool escalation + checkpoint)', async (t) => {
  const body = new FakeBodyAdapter({
    position: { x: 0.5, y: 64, z: 0.5 },
    inventory: { stone_pickaxe: 1 },
  });
  body.connect('local', 1);
  // Flat stone floor y=63, air y=64..66
  for (let x = -4; x <= 8; x++) {
    for (let z = -4; z <= 4; z++) {
      body.setBlock({ x, y: 63, z }, 'stone');
    }
  }
  // Buried iron_ore vein at x=4..5, y=64, z=0 behind stone cover at x=3, y=64, z=0
  body.setBlock({ x: 3, y: 64, z: 0 }, 'stone');
  body.setBlock({ x: 4, y: 64, z: 0 }, 'iron_ore');
  body.setBlock({ x: 5, y: 64, z: 0 }, 'iron_ore');
  // Monkey-patch advanceVoxel/move to collect drops on walk like real server pickup
  const origExec = body.execute.bind(body);
  const ctx = makeBodyCtx(body);
  const dispatch = async (id, args) => {
    const res = await origExec(id, args, ctx);
    body.collectNearbyDrops();
    return res;
  };

  const runner = new ScriptRunner({ wallMs: 8000, overrideDir: null });
  t.after(() => runner.close());

  // 1. Survey scores iron_ore cluster without modifying world
  const surveyRes = await runner.run({ playbook: 'survey', params: { targets: ['iron'], radius: 16 } }, dispatch);
  assert.equal(surveyRes.state, 'ok', JSON.stringify(surveyRes.error));
  assert.equal(surveyRes.returned.status, 'ok');
  assert.equal(surveyRes.returned.candidates[0].block, 'iron_ore');
  assert.equal(surveyRes.returned.candidates[0].count, 2);

  // 2. Gather peels stone cover, mines both iron_ore blocks, sweeps drops, and confirms net_gain=2
  const gatherRes = await runner.run({
    playbook: 'gather',
    params: { item: 'raw_iron', net_gain: 2, radius: 16 },
  }, dispatch);
  assert.equal(gatherRes.state, 'ok', JSON.stringify(gatherRes.error));
  assert.equal(gatherRes.returned.status, 'ok', JSON.stringify(gatherRes.returned));
  assert.ok(gatherRes.returned.confirmed >= 2);
  assert.ok(body.count('raw_iron') >= 2);

  // 3. Gather diamond without iron_pickaxe escalates immediately with needs_tool
  const noToolRes = await runner.run({
    playbook: 'gather',
    params: { item: 'diamond', net_gain: 1, radius: 16 },
  }, dispatch);
  assert.equal(noToolRes.state, 'ok');
  assert.equal(noToolRes.returned.status, 'escalate');
  assert.equal(noToolRes.returned.reason, 'needs_tool');

  // 4. A tight budget allows one confirmed dig, then yields a clean checkpoint.
  body.setBlock({ x: 2, y: 64, z: 2 }, 'coal_ore');
  const cpRes = await runner.run({
    playbook: 'gather',
    params: { item: 'coal', net_gain: 5, radius: 16 },
    maxWriteCalls: 4,
    maxReadCalls: 20,
  }, dispatch);
  assert.equal(cpRes.state, 'ok');
  assert.equal(cpRes.returned.status, 'checkpoint');
  assert.equal(cpRes.returned.reason, 'budget_slice');
  assert.equal(cpRes.returned.confirmed, 1);
  assert.ok(cpRes.returned.checkpoint);
});

test('playbooks unit coverage: travel, transfer, sustain, produce, place, tend', async () => {
  // 1. travel (point + entity) over FakeBodyAdapter
  const bodyTravel = new FakeBodyAdapter({ position: { x: 0.5, y: 64, z: 0.5 } });
  bodyTravel.connect('local', 1);
  bodyTravel.entities.push({ id: 9, name: 'player', username: 'Alex', type: 'player', pos: { x: 5.5, y: 64, z: 0.5 } });
  const execTravel = makeFakeDispatch(bodyTravel);
  const makeCtx = (dispatch) => {
    const mc = Object.fromEntries(
      ['observe', 'find', 'wait', 'look', 'control', 'move', 'equip', 'use', 'dig', 'attack', 'drop', 'window', 'say']
        .map((k) => [k, (args) => dispatch(`mc.${k}`, args)])
    );
    return {
      mc,
      helpers: createHelpers(mc),
      checkpoint: (c) => c,
      emit: async () => {},
      budget: { nearLimit: () => false },
      log: () => {},
    };
  };

  const travelRes = await PLAYBOOK_MODULES.travel.run({ to: { x: 8, y: 64, z: 0 }, segmentDist: 4 }, makeCtx(execTravel));
  assert.equal(travelRes.status, 'ok');

  const followRes = await PLAYBOOK_MODULES.travel.run({ mode: 'entity', player: 'Alex' }, makeCtx(execTravel));
  assert.equal(followRes.status, 'ok');

  // 2. transfer: make_room + give + stash/fetch window index mapping
  const bodyRoom = new FakeBodyAdapter({
    position: { x: 0.5, y: 64, z: 0.5 },
    inventorySlots: Object.fromEntries(Array.from({ length: 36 }, (_, i) => [9 + i, { name: i === 0 ? 'cobblestone' : 'dirt', count: 64 }])),
  });
  bodyRoom.connect('local', 1);
  const roomRes = await PLAYBOOK_MODULES.transfer.run({ mode: 'make_room', freeSlots: 1 }, makeCtx(makeFakeDispatch(bodyRoom)));
  assert.equal(roomRes.status, 'ok');
  assert.ok(roomRes.confirmed >= 1);

  const windowCalls = [];
  const stashMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: { iron_ingot: 4 }, emptySlots: 30 };
      return {
        id: 5,
        isPlayerInventory: false,
        inventoryStart: 27,
        windowGeneration: 2,
        containerSlots: [],
        playerSlots: [{ slot: 9, name: 'iron_ingot', count: 6 }],
      };
    },
    find: async () => [{ block: 'chest', pos: { x: 1, y: 64, z: 0 }, distance: 1 }],
    use: async () => ({ status: 'ok', effects: 'confirmed' }),
    window: async (args) => { windowCalls.push(args); return { status: 'ok', count: args.count, effects: 'confirmed' }; },
  };
  const stashRes = await PLAYBOOK_MODULES.transfer.run({ mode: 'stash', item: 'iron_ingot', count: 4 }, {
    mc: stashMc,
    helpers: createHelpers(stashMc),
    budget: { nearLimit: () => false },
  });
  assert.equal(stashRes.status, 'ok');
  assert.equal(stashRes.confirmed, 4);
  assert.deepEqual(windowCalls[0], { action: 'move', from: 27, to: 0, count: 4, windowId: 5, generation: 2 });
  assert.deepEqual(windowCalls[1], { action: 'close', windowId: 5, generation: 2 });

  // 3. sustain: food eating + tool crafting (never silently spending diamonds)
  const bodySustain = new FakeBodyAdapter({
    position: { x: 0.5, y: 64, z: 0.5 },
    inventory: { bread: 2, oak_log: 2, diamond: 5 },
  });
  bodySustain.connect('local', 1);
  bodySustain.food = 10;
  const sustainFood = await PLAYBOOK_MODULES.sustain.run({ needs: ['food'] }, makeCtx(makeFakeDispatch(bodySustain)));
  assert.equal(sustainFood.status, 'ok');
  assert.equal(bodySustain.food, 14);

  const sustainNoDiamond = await PLAYBOOK_MODULES.sustain.run({ needs: ['tool'], tool: 'diamond_pickaxe' }, makeCtx(makeFakeDispatch(bodySustain)));
  assert.equal(sustainNoDiamond.status, 'escalate');
  assert.equal(sustainNoDiamond.reason, 'diamond_craft_requires_approval');

  // 4. produce: craft + smelt verification
  const bodyCraft = new FakeBodyAdapter({ position: { x: 0.5, y: 64, z: 0.5 }, inventory: { oak_log: 2 } });
  bodyCraft.connect('local', 1);
  const craftRes = await PLAYBOOK_MODULES.produce.run({ method: 'craft', item: 'oak_planks', count: 1 }, makeCtx(makeFakeDispatch(bodyCraft)));
  assert.equal(craftRes.status, 'ok');
  assert.equal(bodyCraft.count('oak_planks'), 4);

  let furnacePolls = 0;
  let quickMoved = false;
  const smeltCalls = [];
  const smeltMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: { raw_iron: 2, coal: 1 } };
      if (what === 'blocks') return { blocks: [{ pos: { x: 1, y: 63, z: 0 }, state: 'known', block: 'stone' }] };
      furnacePolls++;
      return {
        id: 7,
        isPlayerInventory: false,
        inventoryStart: 3,
        windowGeneration: 1,
        properties: { 0: 200 },
        containerSlots: furnacePolls >= 2 && !quickMoved ? [{ slot: 2, name: 'iron_ingot', count: 2 }] : [],
        playerSlots: [
          { slot: 36, name: 'raw_iron', count: 2 },
          { slot: 37, name: 'coal', count: 1 },
        ],
      };
    },
    find: async () => [{ block: 'furnace', pos: { x: 1, y: 64, z: 0 }, distance: 1 }],
    use: async () => ({ status: 'ok', effects: 'confirmed' }),
    wait: async () => ({ status: 'ok', effects: 'confirmed' }),
    window: async (args) => {
      smeltCalls.push(args);
      if (args.action === 'quickMove' && args.slot === 2) quickMoved = true;
      return { status: 'ok', count: args.count, effects: 'confirmed' };
    },
  };
  const smeltRes = await PLAYBOOK_MODULES.produce.run({ method: 'smelt', input: 'raw_iron', output: 'iron_ingot', count: 2 }, {
    mc: smeltMc,
    helpers: createHelpers(smeltMc),
    budget: { nearLimit: () => false },
  });
  assert.equal(smeltRes.status, 'ok');
  assert.equal(smeltRes.confirmed, 2);
  assert.equal(smeltCalls[0].from, 30); // furnace invStart=3 + (36-9) = 30
  assert.equal(smeltCalls[0].to, 0);

  // 5. place: batch placement over FakeBodyAdapter
  const bodyPlace = new FakeBodyAdapter({ position: { x: 0.5, y: 64, z: 0.5 }, inventory: { cobblestone: 3 } });
  bodyPlace.connect('local', 1);
  bodyPlace.setBlock({ x: 1, y: 63, z: 0 }, 'stone');
  bodyPlace.setBlock({ x: 2, y: 63, z: 0 }, 'stone');
  const placeRes = await PLAYBOOK_MODULES.place.run({
    item: 'cobblestone',
    block: 'cobblestone',
    cells: [{ x: 1, y: 64, z: 0 }, { x: 2, y: 64, z: 0 }],
    normal: { x: 0, y: 1, z: 0 },
  }, makeCtx(makeFakeDispatch(bodyPlace)));
  assert.equal(placeRes.status, 'ok');
  assert.equal(placeRes.confirmed, 2);
  assert.equal(bodyPlace.blockAt({ x: 1, y: 64, z: 0 }), 'cobblestone');
  assert.equal(bodyPlace.blockAt({ x: 2, y: 64, z: 0 }), 'cobblestone');

  // 6. tend: harvest mature wheat (age 7) while skipping immature (age 3) and replant
  const bodyTend = new FakeBodyAdapter({ position: { x: 0.5, y: 64, z: 0.5 }, inventory: { wheat_seeds: 2 } });
  bodyTend.connect('local', 1);
  bodyTend.setBlock({ x: 1, y: 63, z: 0 }, 'farmland');
  bodyTend.setBlock({ x: 2, y: 63, z: 0 }, 'farmland');
  bodyTend.setBlock({ x: 1, y: 64, z: 0 }, 'wheat', { age: 7 });
  bodyTend.setBlock({ x: 2, y: 64, z: 0 }, 'wheat', { age: 3 });
  const tendRes = await PLAYBOOK_MODULES.tend.run({ crop: 'wheat', radius: 6 }, makeCtx(makeFakeDispatch(bodyTend)));
  assert.equal(tendRes.status, 'ok');
  assert.equal(tendRes.confirmed, 1);

  // 7. M3-A normalizeRunScriptInvocation canonical params align cleanly with M3-B playbooks
  const norm = normalizeRunScriptInvocation({
    playbook: 'place',
    params: {
      block: 'cobblestone',
      mode: 'build',
      clearBeforePlace: true,
      cells: [{ pos: { x: 3, y: 64, z: 0 }, normal: { x: 0, y: 1, z: 0 }, want: { block: 'cobblestone' } }],
    },
  });
  assert.equal(norm.mode, 'playbook');
  bodyPlace.setBlock({ x: 3, y: 63, z: 0 }, 'stone');
  const normPlaceRes = await PLAYBOOK_MODULES.place.run(norm.params, makeCtx(makeFakeDispatch(bodyPlace)));
  assert.equal(normPlaceRes.status, 'ok');
  assert.equal(normPlaceRes.confirmed, 1);
  assert.equal(bodyPlace.blockAt({ x: 3, y: 64, z: 0 }), 'cobblestone');
});

test('R1-C P2-1/P2-2: canonical containment, safe ESM object/template export strip, and per-playbook isolation', async (t) => {
  // 1. Safe ESM strip allows export/import tokens in object keys, default object literals, templates, regexes, classes.
  const compiled = compileSingleFileEsm(`
    export const meta = { export: 1, import: 2 };
    export default { export: 3 };
    const tmpl = \`export \${JSON.stringify({ export: 4 })}\`;
    const re = /export\\s+const/;
    class Box { export = 1; exportMethod() { return 2; } }
    export async function run() { return { meta, tmpl, re: re.source, b: new Box().export }; }
  `, 'survey');
  assert.doesNotMatch(compiled, /^\s*export\s/m);
  const exportsObj = new Function(`return ${compiled};`)();
  assert.equal(exportsObj.meta.export, 1);
  assert.equal(exportsObj.default.export, 3);
  assert.equal((await exportsObj.run()).b, 1);

  assert.throws(
    () => compileSingleFileEsm('if (true) { export const bad = 1; }', 'bad'),
    { code: 'BAD_ARGUMENT', message: /Unexpected nested export/ }
  );

  // 2. Per-playbook isolation: invalid override on book A must not break book B, while requesting A fails clearly.
  const root = mkdtempSync(join(tmpdir(), 'gemini-ovo-iso-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const overrideDir = join(root, 'overrides');
  const outsideFile = join(root, 'outside-secret.js');
  mkdirSync(overrideDir, { recursive: true });
  writeFileSync(outsideFile, 'export async function run() { return { leaked: true }; }', 'utf8');

  writeFileSync(join(overrideDir, 'survey.js'), `
    export const META = Object.freeze({ id: 'survey', version: 2, export: 'ok' });
    export async function run() { return { status: 'ok', playbook: 'survey', tag: 'isolated-ok' }; }
  `, 'utf8');
  writeFileSync(join(overrideDir, 'gather.js'), `
    import fs from 'node:fs';
    export async function run() { return { status: 'ok' }; }
  `, 'utf8');
  writeFileSync(join(overrideDir, 'place.js'), `
    export async function run() { const = 1; }
  `, 'utf8');

  const rt = loadPlaybookRuntime({ overrideDir });
  assert.deepEqual(rt.overridesApplied, ['survey']);
  assert.ok(rt.overrideErrors.gather);
  assert.ok(rt.overrideErrors.place);

  const runner = new ScriptRunner({ wallMs: 5000, overrideDir });
  t.after(() => runner.close());

  const okSurvey = await runner.run({ playbook: 'survey', params: {} }, () => ({}));
  assert.equal(okSurvey.state, 'ok', JSON.stringify(okSurvey.error));
  assert.equal(okSurvey.returned.tag, 'isolated-ok');

  assert.throws(() => runner.run({ playbook: 'gather', params: { item: 'coal' } }, () => ({})), { code: 'BAD_ARGUMENT' });
  assert.throws(() => runner.run({ playbook: 'place', params: { block: 'stone' } }, () => ({})), { code: 'BAD_ARGUMENT' });

  // 3. Canonical containment: junctioned overrideDir works; out-of-tree symlink override is rejected before readFileSync.
  const juncDir = join(root, 'junc-overrides');
  const realDir = join(root, 'real-overrides');
  mkdirSync(realDir, { recursive: true });
  writeFileSync(join(realDir, 'survey.js'), `
    export const META = { id: 'survey' };
    export async function run() { return { status: 'ok', tag: 'junction-ok' }; }
  `, 'utf8');
  symlinkSync(realDir, juncDir, 'junction');

  const juncRes = await runner.run({ playbook: 'survey', params: {}, overrideDir: juncDir }, () => ({}));
  assert.equal(juncRes.state, 'ok', JSON.stringify(juncRes.error));
  assert.equal(juncRes.returned.tag, 'junction-ok');

  let symlinkCreated = false;
  try {
    symlinkSync(outsideFile, join(realDir, 'travel.js'), 'file');
    symlinkCreated = true;
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  }
  if (symlinkCreated) {
    // Out-of-tree link on travel must not break survey, while requesting travel is rejected cleanly.
    const surveyWithBadTravel = await runner.run({ playbook: 'survey', params: {}, overrideDir: juncDir }, () => ({}));
    assert.equal(surveyWithBadTravel.state, 'ok');
    assert.throws(
      () => runner.run({ playbook: 'travel', params: { to: { x: 1, y: 64, z: 0 } }, overrideDir: juncDir }, () => ({})),
      { code: 'BAD_ARGUMENT', message: /Unsafe override/ }
    );
  }
});

test('R1-C P1-1 & P1-9: transfer make_room keepItems/avoidHeading/no stepAway:false + exact multi-stack give/stash/fetch', async () => {
  const makeCtxFromMc = (mc) => ({
    mc,
    helpers: createHelpers(mc),
    budget: { nearLimit: () => false },
  });

  // 1. P1-1: make_room passes keepItems & avoidHeading (including 0) and never falls back to stepAway:false.
  const dropCalls = [];
  let freeSlots = 0;
  const makeRoomMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0.5, y: 64, z: 0.5 }, inventory: { dirt: 64, cobblestone: 64 }, emptySlots: freeSlots };
      return {
        min: { x: -2, y: 63, z: -2 },
        max: { x: 2, y: 66, z: 2 },
        size: { x: 5, y: 4, z: 5 },
        palette: ['stone', 'air'],
        rle: [[0, 25], [1, 75]],
        complete: true,
      };
    },
    drop: async (args) => {
      dropCalls.push(args);
      freeSlots = 2;
      return { status: 'ok', item: 'dirt', count: 64, effects: 'confirmed' };
    },
    move: async () => ({ status: 'ok', reached: true, pos: { x: 1.5, y: 64, z: 0.5 }, effects: 'confirmed' }),
  };
  const roomRecover = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'make_room', minEmptySlots: 2, keepItems: ['cobblestone'], avoidHeading: 0 },
    makeCtxFromMc(makeRoomMc)
  );
  assert.equal(roomRecover.status, 'ok');
  assert.equal(dropCalls.length, 1);
  for (const call of dropCalls) {
    assert.equal(call.auto, true);
    assert.equal(call.stepAway, true);
    assert.deepEqual(call.keepItems, ['cobblestone']);
    assert.deepEqual(call.avoidHeading, { x: 0, z: -1 });
    assert.deepEqual(validateCapabilityArgs('mc.drop', call).avoidHeading, { x: 0, z: -1 });
  }

  // A blocked tunnel toss stays blocked; the playbook doesn't move or retry.
  const stuckCalls = [];
  const stuckRoomMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0.5, y: 64, z: 0.5 }, inventory: { dirt: 64 }, emptySlots: 0 };
      return { min: { x: 0, y: 63, z: 0 }, max: { x: 0, y: 65, z: 0 }, size: { x: 1, y: 3, z: 1 }, palette: ['stone'], rle: [[0, 3]], complete: true };
    },
    drop: async (args) => {
      stuckCalls.push(args);
      return { status: 'blocked', reason: 'no_step_away_exit', effects: 'confirmed' };
    },
    move: async () => assert.fail('make_room must not reposition blindly'),
  };
  const stuckRes = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'make_room', minEmptySlots: 1, keepItems: ['cobblestone'] },
    makeCtxFromMc(stuckRoomMc)
  );
  assert.equal(stuckRes.status, 'escalate');
  assert.equal(stuckRes.reason, 'no_step_away_exit');
  assert.equal(stuckCalls.length, 1);
  assert.ok(stuckCalls.every((c) => c.stepAway === true));

  // 2. P1-9: give loops across multiple stacks (128 items) and refuses ok when inventory is short.
  let invCobble = 128;
  const giveDrops = [];
  const giveMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: invCobble > 0 ? { cobblestone: invCobble } : {}, emptySlots: 34 };
      const playerSlots = [];
      if (invCobble > 64) {
        playerSlots.push({ slot: 9, name: 'cobblestone', count: 64 });
        playerSlots.push({ slot: 10, name: 'cobblestone', count: invCobble - 64 });
      } else if (invCobble > 0) {
        playerSlots.push({ slot: 9, name: 'cobblestone', count: invCobble });
      }
      return { id: 0, isPlayerInventory: true, playerSlots };
    },
    find: async () => [{ id: 12, username: 'Alex', distance: 2, pos: { x: 2, y: 64, z: 0 } }],
    drop: async (args) => {
      giveDrops.push(args);
      invCobble -= args.count;
      return { status: 'ok', item: args.item, count: args.count, effects: 'confirmed' };
    },
  };
  const giveOk = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'give', toPlayer: 'Alex', items: [{ item: 'cobblestone', count: 128 }] },
    makeCtxFromMc(giveMc)
  );
  assert.equal(giveOk.status, 'ok');
  assert.equal(giveOk.confirmed, 128);
  assert.equal(giveOk.remaining, 0);
  assert.equal(giveDrops.length, 2);
  assert.ok(giveDrops.every((d) => d.count <= 64));

  invCobble = 40;
  const giveShort = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'give', toPlayer: 'Alex', items: [{ item: 'cobblestone', count: 100 }] },
    makeCtxFromMc(giveMc)
  );
  assert.equal(giveShort.status, 'escalate');
  assert.equal(giveShort.confirmed, 40);
  assert.equal(giveShort.remaining, 60);

  // 3. P1-9: stash clamps move to partial stack room (14), spills remainder (50) to empty slot, and rejects incomplete transfer.
  const stashMoves = [];
  const stashMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: { iron_ingot: 64 }, emptySlots: 30 };
      return {
        id: 5,
        isPlayerInventory: false,
        inventoryStart: 27,
        windowGeneration: 3,
        containerSlots: [{ slot: 0, name: 'iron_ingot', count: 50, maxStackSize: 64 }],
        playerSlots: [{ slot: 9, name: 'iron_ingot', count: 64, maxStackSize: 64 }],
      };
    },
    find: async () => [{ block: 'chest', pos: { x: 1, y: 64, z: 0 }, distance: 1 }],
    use: async () => ({ status: 'ok', effects: 'confirmed' }),
    window: async (args) => {
      if (args.action === 'quickMove') stashMoves.push(args);
      return { status: 'ok', count: args.action === 'quickMove' ? 64 : args.count, effects: 'confirmed' };
    },
  };
  const stashClampOk = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'stash', items: [{ item: 'iron_ingot', count: 64 }] },
    makeCtxFromMc(stashMc)
  );
  assert.equal(stashClampOk.status, 'ok');
  assert.equal(stashClampOk.confirmed, 64);
  assert.equal(stashClampOk.remaining, 0);
  assert.deepEqual(stashMoves.map((m) => m.slot), [27]);

  // Incomplete fetch (only 30 in chest when 64 requested) must escalate, never ok.
  const fetchMoves = [];
  const fetchMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: {}, emptySlots: 36 };
      return {
        id: 6,
        isPlayerInventory: false,
        inventoryStart: 27,
        windowGeneration: 1,
        containerSlots: [{ slot: 0, name: 'iron_ingot', count: 30, maxStackSize: 64 }],
        playerSlots: [{ slot: 9, name: 'iron_ingot', count: 50, maxStackSize: 64 }],
      };
    },
    find: async () => [{ block: 'chest', pos: { x: 1, y: 64, z: 0 }, distance: 1 }],
    use: async () => ({ status: 'ok', effects: 'confirmed' }),
    window: async (args) => {
      if (args.action === 'quickMove') fetchMoves.push(args);
      return { status: 'ok', count: args.action === 'quickMove' ? 30 : args.count, effects: 'confirmed' };
    },
  };
  const fetchShort = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'fetch', items: [{ item: 'iron_ingot', count: 64 }] },
    makeCtxFromMc(fetchMc)
  );
  assert.equal(fetchShort.status, 'escalate');
  assert.equal(fetchShort.confirmed, 30);
  assert.equal(fetchShort.remaining, 34);
  assert.deepEqual(fetchMoves.map((m) => m.slot), [0]);
});

test('R1-C P1-2 & P1-3: gather enforces maxBreakBudget, live lava guard, target vs net_gain, and #logs/#ores tags', async () => {
  // 1. Hard maxBreakBudget=1 and live lava hazard guard over FakeBodyAdapter.
  const body = new FakeBodyAdapter({
    position: { x: 0.5, y: 64, z: 0.5 },
    inventory: { iron_pickaxe: 1 },
  });
  body.connect('local', 1);
  for (let x = -2; x <= 6; x++) {
    for (let z = -3; z <= 3; z++) {
      body.setBlock({ x, y: 63, z }, 'stone');
    }
  }
  body.setBlock({ x: 2, y: 64, z: 0 }, 'coal_ore');
  body.setBlock({ x: 3, y: 64, z: 1 }, 'coal_ore'); // Diagonal ore adjacent to lava.
  body.setBlock({ x: 4, y: 64, z: 1 }, 'lava');

  const origExec = body.execute.bind(body);
  const ctx = makeBodyCtx(body);
  const dugPositions = [];
  const dispatch = async (id, args) => {
    if (id === 'mc.dig') dugPositions.push(args.pos);
    const res = await origExec(id, args, ctx);
    body.collectNearbyDrops();
    return res;
  };
  const makeFakeMc = () => Object.fromEntries(
    ['observe', 'find', 'wait', 'look', 'control', 'move', 'equip', 'use', 'dig', 'attack', 'drop', 'window', 'say']
      .map((k) => [k, (args) => dispatch(`mc.${k}`, args)])
  );
  const mc = makeFakeMc();

  // With maxBreakBudget=1 and net_gain=2: digs at most 1 block total, never digs lava-adjacent (3,64,1), escalates break_budget_exhausted.
  const budgetRes = await PLAYBOOK_MODULES.gather.run(
    { item: 'coal_ore', net_gain: 2, maxBreakBudget: 1, radius: 16 },
    { mc, helpers: createHelpers(mc), checkpoint: (c) => c, emit: async () => {}, budget: { nearLimit: () => false } }
  );
  assert.equal(budgetRes.status, 'escalate');
  assert.equal(budgetRes.reason, 'break_budget_exhausted');
  assert.equal(dugPositions.length, 1);
  assert.deepEqual(dugPositions[0], { x: 2, y: 64, z: 0 });
  assert.equal(body.blockAt({ x: 3, y: 64, z: 1 }), 'coal_ore');

  // Even without maxBreakBudget, gather must not dig lava-adjacent (3,64,1).
  dugPositions.length = 0;
  const lavaGuardRes = await PLAYBOOK_MODULES.gather.run(
    { item: 'coal_ore', net_gain: 1, radius: 16 },
    { mc, helpers: createHelpers(mc), checkpoint: (c) => c, emit: async () => {}, budget: { nearLimit: () => false } }
  );
  assert.equal(lavaGuardRes.status, 'escalate');
  assert.equal(dugPositions.length, 0);
  assert.equal(body.blockAt({ x: 3, y: 64, z: 1 }), 'coal_ore');

  // 2. target vs net_gain + #logs/#ores predicate matching.
  const bodyLogs = new FakeBodyAdapter({
    position: { x: 0.5, y: 64, z: 0.5 },
    inventory: { oak_log: 5, crimson_stem: 1 },
  });
  bodyLogs.connect('local', 1);
  for (let x = -2; x <= 6; x++) {
    for (let z = -2; z <= 2; z++) {
      bodyLogs.setBlock({ x, y: 63, z }, 'dirt');
    }
  }
  bodyLogs.setBlock({ x: 2, y: 64, z: 0 }, 'oak_log');
  bodyLogs.setBlock({ x: 2, y: 65, z: 0 }, 'birch_log');
  bodyLogs.setBlock({ x: 3, y: 64, z: 0 }, 'oak_log');

  const logExec = bodyLogs.execute.bind(bodyLogs);
  const logCtx = makeBodyCtx(bodyLogs);
  const logDigs = [];
  const logMc = Object.fromEntries(
    ['observe', 'find', 'wait', 'look', 'control', 'move', 'equip', 'use', 'dig', 'attack', 'drop', 'window', 'say']
      .map((k) => [k, async (args) => {
        if (k === 'dig') logDigs.push(args.pos);
        const r = await logExec(`mc.${k}`, args, logCtx);
        bodyLogs.collectNearbyDrops();
        return r;
      }])
  );

  // Already have 6 logs (5 oak_log + 1 crimson_stem); target=6 returns ok with 0 digs.
  const alreadyMet = await PLAYBOOK_MODULES.gather.run(
    { item: '#logs', target: 6, radius: 12 },
    { mc: logMc, helpers: createHelpers(logMc), checkpoint: (c) => c, emit: async () => {}, budget: { nearLimit: () => false } }
  );
  assert.equal(alreadyMet.status, 'ok');
  assert.equal(alreadyMet.confirmed, 0);
  assert.equal(alreadyMet.remaining, 0);
  assert.equal(logDigs.length, 0);

  // target=8 with 6 existing logs mines only 2 additional logs (total 8).
  const target8 = await PLAYBOOK_MODULES.gather.run(
    { item: '#logs', target: 8, radius: 12 },
    { mc: logMc, helpers: createHelpers(logMc), checkpoint: (c) => c, emit: async () => {}, budget: { nearLimit: () => false } }
  );
  assert.equal(target8.status, 'ok');
  assert.equal(target8.confirmed, 2);
  assert.equal(bodyLogs.count('oak_log') + bodyLogs.count('birch_log') + bodyLogs.count('crimson_stem'), 8);
});

test('R1-C P1-4, P1-8, P1-10, P1-11, P1-12, P2-5: place, produce, tend, travel, sustain regressions', async () => {
  // 1. P1-4 & P1-10 (place): omitted posture preserved; includeProps=true detects slab type mismatch.
  const useCalls = [];
  const obsCalls = [];
  const placeMc = {
    observe: async (args) => {
      obsCalls.push(args);
      if (args.what === 'state') return { pos: { x: 0.5, y: 64, z: 0.5 }, inventory: { oak_slab: 4 } };
      return {
        blocks: args.positions.map((pos) =>
          pos.x === 1
            ? { pos, state: 'known', block: 'oak_slab', properties: { type: 'bottom' } }
            : { pos, state: 'known', block: 'air', properties: {} }
        ),
      };
    },
    equip: async () => ({ status: 'ok', equipped: true, effects: 'confirmed' }),
    use: async (args) => {
      useCalls.push(args);
      return { status: 'ok', confirmed: true, effects: 'confirmed' };
    },
  };
  const placeMismatch = await PLAYBOOK_MODULES.place.run(
    {
      block: 'oak_slab',
      cells: [{ pos: { x: 1, y: 64, z: 0 }, want: { block: 'oak_slab', props: { type: 'top' } } }],
    },
    { mc: placeMc, helpers: createHelpers(placeMc), budget: { nearLimit: () => false } }
  );
  assert.equal(obsCalls.some((o) => o.what === 'blocks' && o.includeProps === true), true);
  assert.equal(placeMismatch.status, 'escalate');
  assert.equal(placeMismatch.reason, 'property_mismatch');
  assert.equal(placeMismatch.confirmed, 0);
  assert.equal(placeMismatch.remaining, 1);

  const placeOmitPosture = await PLAYBOOK_MODULES.place.run(
    {
      block: 'oak_slab',
      cells: [{ pos: { x: 2, y: 64, z: 0 }, want: { block: 'oak_slab', props: { type: 'top' } } }],
    },
    { mc: placeMc, helpers: createHelpers(placeMc), budget: { nearLimit: () => false } }
  );
  assert.equal(placeOmitPosture.status, 'ok');
  assert.equal(Object.hasOwn(useCalls[0], 'posture'), false);

  // 2. P1-8 (produce): yield-aware batch repetitions & multi-batch loop > 64 reps.
  const bodyCraft = new FakeBodyAdapter({ position: { x: 0.5, y: 64, z: 0.5 }, inventory: { oak_log: 2 } });
  bodyCraft.connect('local', 1);
  const craftExec = bodyCraft.execute.bind(bodyCraft);
  const craftCtx = makeBodyCtx(bodyCraft);
  const craftMc = Object.fromEntries(
    ['observe', 'find', 'wait', 'look', 'control', 'move', 'equip', 'use', 'dig', 'attack', 'drop', 'window', 'say']
      .map((k) => [k, (args) => craftExec(`mc.${k}`, args, craftCtx)])
  );
  const planks8 = await PLAYBOOK_MODULES.produce.run(
    { method: 'craft', item: 'oak_planks', count: 8 },
    { mc: craftMc, helpers: createHelpers(craftMc), budget: { nearLimit: () => false } }
  );
  assert.equal(planks8.status, 'ok');
  assert.equal(planks8.confirmed, 8);
  assert.equal(bodyCraft.count('oak_planks'), 8);
  assert.equal(bodyCraft.count('oak_log'), 0);

  let mockPlanks = 0;
  const craftCalls = [];
  const batchProduceMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 }, inventory: { oak_planks: mockPlanks, oak_log: 100 } }),
    find: async () => ({ recipes: [{ item: 'oak_planks', yield: 4, requiresTable: false }] }),
    window: async (args) => {
      craftCalls.push(args);
      mockPlanks += args.count * 4;
      return { status: 'ok', crafted: args.count * 4, effects: 'confirmed' };
    },
  };
  const batchRes = await PLAYBOOK_MODULES.produce.run(
    { method: 'craft', item: 'oak_planks', count: 300 },
    { mc: batchProduceMc, helpers: createHelpers(batchProduceMc), budget: { nearLimit: () => false } }
  );
  assert.equal(batchRes.status, 'ok');
  assert.equal(batchRes.confirmed, 300);
  assert.deepEqual(craftCalls.map((c) => c.count), [64, 11]);

  // 3. P1-11 (tend): reports { harvested, replanted } separately and refuses to mask replant failure as ok.
  const tendUseCalls = [];
  const tendFailMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0.5, y: 64, z: 0.5 }, inventory: { wheat_seeds: 1 } };
      return { blocks: [{ pos: { x: 1, y: 64, z: 0 }, state: 'known', block: 'wheat', properties: { age: 7 } }] };
    },
    find: async ({ kind }) => (kind === 'blocks' ? [{ pos: { x: 1, y: 64, z: 0 }, block: 'wheat' }] : []),
    dig: async () => ({ status: 'ok', broken: true, effects: 'confirmed' }),
    equip: async () => ({ status: 'ok', equipped: true, effects: 'confirmed' }),
    use: async (args) => {
      tendUseCalls.push(args);
      return { status: 'blocked', reason: 'unsupported_face', effects: 'confirmed' };
    },
  };
  const tendFailRes = await PLAYBOOK_MODULES.tend.run(
    { target: 'wheat', action: 'harvest', radius: 6 },
    { mc: tendFailMc, helpers: createHelpers(tendFailMc), budget: { nearLimit: () => false } }
  );
  assert.equal(tendFailRes.status, 'escalate');
  assert.equal(tendFailRes.harvested, 1);
  assert.equal(tendFailRes.replanted, 0);
  assert.deepEqual(tendUseCalls[0].want, { block: 'wheat' });

  const replantWantCalls = [];
  const replantMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0.5, y: 64, z: 0.5 }, inventory: { carrot: 1 } };
      return { blocks: [{ pos: { x: 1, y: 64, z: 0 }, state: 'known', block: 'air' }] };
    },
    find: async () => [{ pos: { x: 1, y: 63, z: 0 }, block: 'farmland' }],
    equip: async () => ({ status: 'ok', equipped: true, effects: 'confirmed' }),
    use: async (args) => {
      replantWantCalls.push(args);
      return { status: 'ok', confirmed: true, effects: 'confirmed' };
    },
  };
  const replantOk = await PLAYBOOK_MODULES.tend.run(
    { target: 'carrots', action: 'replant', radius: 6 },
    { mc: replantMc, helpers: createHelpers(replantMc), budget: { nearLimit: () => false } }
  );
  assert.equal(replantOk.status, 'ok');
  assert.equal(replantOk.harvested, 0);
  assert.equal(replantOk.replanted, 1);
  assert.deepEqual(replantWantCalls[0].want, { block: 'carrots' });

  // 4. P1-12 (travel): to takes precedence over anchor; follow mode escalates on consecutive no_path.
  const travelMoves = [];
  let travelMcPos = { x: 0, y: 64, z: 0 };
  const travelMc = {
    observe: async () => ({ pos: travelMcPos }),
    move: async (args) => {
      travelMoves.push(args);
      travelMcPos = args.to;
      return { status: 'ok', reached: true, pos: args.to, distance: 0, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
    },
  };
  const travelDestRes = await PLAYBOOK_MODULES.travel.run(
    { to: { x: 12, y: 64, z: 0 }, anchor: { x: -30, y: 64, z: 0 }, leash: 50 },
    { mc: travelMc, helpers: createHelpers(travelMc), budget: { nearLimit: () => false } }
  );
  assert.equal(travelDestRes.status, 'ok');
  assert.deepEqual(travelMoves[0].to, { x: 12, y: 64, z: 0 });

  const followFailMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 } }),
    find: async () => [{ id: 9, name: 'player', username: 'Alex', pos: { x: 20, y: 64, z: 0 } }],
    move: async () => ({ status: 'blocked', reached: false, reason: 'no_path', effects: 'confirmed' }),
    wait: async () => ({ status: 'ok', effects: 'confirmed' }),
  };
  const followFail = await PLAYBOOK_MODULES.travel.run(
    { mode: 'follow', follow: true, player: 'Alex', steps: 3 },
    { mc: followFailMc, helpers: createHelpers(followFailMc), budget: { nearLimit: () => false } }
  );
  assert.equal(followFail.status, 'escalate');
  assert.equal(followFail.reason, 'no_path');
  assert.equal(followFail.confirmed, 0);

  // 5. P2-5 (sustain): multi-bite eating loop reaches minFood=14 and escalates if food runs out short.
  const bodyHungry = new FakeBodyAdapter({ position: { x: 0.5, y: 64, z: 0.5 }, inventory: { bread: 4 } });
  bodyHungry.connect('local', 1);
  bodyHungry.food = 2;
  const hungryExec = bodyHungry.execute.bind(bodyHungry);
  const hungryCtx = makeBodyCtx(bodyHungry);
  const hungryMc = Object.fromEntries(
    ['observe', 'find', 'wait', 'look', 'control', 'move', 'equip', 'use', 'dig', 'attack', 'drop', 'window', 'say']
      .map((k) => [k, (args) => hungryExec(`mc.${k}`, args, hungryCtx)])
  );
  const sustainMulti = await PLAYBOOK_MODULES.sustain.run(
    { needs: ['food'], minFood: 14 },
    { mc: hungryMc, helpers: createHelpers(hungryMc), budget: { nearLimit: () => false } }
  );
  assert.equal(sustainMulti.status, 'ok');
  assert.equal(bodyHungry.food, 14);
  assert.equal(bodyHungry.count('bread'), 1);

  const bodyStarving = new FakeBodyAdapter({ position: { x: 0.5, y: 64, z: 0.5 }, inventory: { bread: 1 } });
  bodyStarving.connect('local', 1);
  bodyStarving.food = 2;
  const starveExec = bodyStarving.execute.bind(bodyStarving);
  const starveCtx = makeBodyCtx(bodyStarving);
  const starveMc = Object.fromEntries(
    ['observe', 'find', 'wait', 'look', 'control', 'move', 'equip', 'use', 'dig', 'attack', 'drop', 'window', 'say']
      .map((k) => [k, (args) => starveExec(`mc.${k}`, args, starveCtx)])
  );
  const sustainShort = await PLAYBOOK_MODULES.sustain.run(
    { needs: ['food'], minFood: 14 },
    { mc: starveMc, helpers: createHelpers(starveMc), budget: { nearLimit: () => false } }
  );
  assert.equal(sustainShort.status, 'escalate');
  assert.equal(sustainShort.remaining, 1);
  assert.equal(bodyStarving.food, 6);
});

test('R2 Group C regressions: P1-2, P1-4, P1-5, P1-6, P1-8, P1-9, P1-10, and P2-3a', async (t) => {
  // 1. P1-2: 3-hop moveSegmented + retry deducts edits.broken/edits.placed from remaining budget.
  const segMoveCalls = [];
  const segMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 } }),
    look: async () => ({ status: 'ok', effects: 'confirmed' }),
    control: async () => ({ status: 'ok', effects: 'confirmed' }),
    move: async (args) => {
      validateCapabilityArgs('mc.move', args);
      segMoveCalls.push(args);
      if (segMoveCalls.length === 1) {
        return { status: 'ok', reached: true, pos: { x: 24, y: 64, z: 0 }, edits: { broken: 1, placed: 0 }, effects: 'confirmed' };
      }
      if (segMoveCalls.length === 2) {
        return {
          status: 'blocked',
          dispatch: 'notSent',
          reached: false,
          pos: { x: 40, y: 64, z: 0 },
          edits: { broken: 0, placed: 1 },
          effects: 'confirmed',
        };
      }
      if (segMoveCalls.length === 3) {
        return { status: 'ok', reached: true, pos: { x: 48, y: 64, z: 0 }, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
      }
      return { status: 'ok', reached: true, pos: { x: 72, y: 64, z: 0 }, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
    },
  };
  const segHelpers = createHelpers(segMc);
  const segRes = await segHelpers.moveSegmented(
    { x: 72, y: 64, z: 0 },
    { segmentDist: 24, route: 'wilderness', maxBreak: 1, maxPlace: 1 }
  );
  assert.equal(segRes.reached, true);
  assert.deepEqual(segRes.edits, { broken: 1, placed: 1 });
  assert.equal(segMoveCalls.length, 4);
  assert.deepEqual(
    segMoveCalls.map((c) => [c.maxBreak, c.maxPlace]),
    [[1, 1], [0, 1], [0, 0], [0, 0]]
  );

  // 2. P1-4: give respects keepItems without allowKeepItem:true; make_room minEmptySlots:0 drops 0.
  const roomZeroDropCalls = [];
  const roomZeroMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 }, inventory: { dirt: 64 }, emptySlots: 0 }),
    drop: async (args) => {
      roomZeroDropCalls.push(args);
      return { status: 'ok', item: 'dirt', count: 64, effects: 'confirmed' };
    },
  };
  const roomZeroRes = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'make_room', minEmptySlots: 0 },
    { mc: roomZeroMc, helpers: createHelpers(roomZeroMc), budget: { nearLimit: () => false } }
  );
  assert.equal(roomZeroRes.status, 'ok');
  assert.equal(roomZeroRes.confirmed, 0);
  assert.equal(roomZeroRes.remaining, 0);
  assert.equal(roomZeroDropCalls.length, 0);

  const giveKeepDrops = [];
  let cobbleInv = 4;
  const giveKeepMc = {
    observe: async ({ what }) => {
      if (what === 'state') {
        return {
          pos: { x: 0, y: 64, z: 0 },
          inventory: { ...(cobbleInv > 0 ? { cobblestone: cobbleInv } : {}), diamond_pickaxe: 1 },
          emptySlots: 30,
        };
      }
      return {
        id: 0,
        isPlayerInventory: true,
        playerSlots: [
          ...(cobbleInv > 0 ? [{ slot: 9, name: 'cobblestone', count: cobbleInv }] : []),
          { slot: 10, name: 'diamond_pickaxe', count: 1 },
        ],
      };
    },
    find: async () => [{ id: 12, username: 'Alex', distance: 2, pos: { x: 2, y: 64, z: 0 } }],
    drop: async (args) => {
      validateCapabilityArgs('mc.drop', args);
      giveKeepDrops.push(args);
      if (args.item === 'cobblestone') cobbleInv -= args.count;
      return { status: 'ok', item: args.item, count: args.count, effects: 'confirmed' };
    },
  };
  const giveKeepRes = await PLAYBOOK_MODULES.transfer.run(
    {
      mode: 'give',
      toPlayer: 'Alex',
      items: [{ item: 'cobblestone', count: 4 }, { item: 'diamond_pickaxe', count: 1 }],
      keepItems: ['diamond_pickaxe'],
    },
    { mc: giveKeepMc, helpers: createHelpers(giveKeepMc), budget: { nearLimit: () => false } }
  );
  assert.equal(giveKeepRes.status, 'escalate');
  assert.equal(giveKeepRes.reason, 'keep_item_protected');
  assert.equal(giveKeepRes.confirmed, 4);
  assert.equal(giveKeepRes.remaining, 1);
  assert.equal(giveKeepDrops.length, 1);
  assert.equal(giveKeepDrops[0].item, 'cobblestone');
  assert.equal(Object.hasOwn(giveKeepDrops[0], 'allowKeepItem'), false);

  // 3. P1-5: gather({ item: 'flint', target: 8 }) searches gravel but NEVER counts gravel in inventory.
  const bodyFlint = new FakeBodyAdapter({
    position: { x: 0.5, y: 64, z: 0.5 },
    inventory: { gravel: 16, iron_shovel: 1 },
  });
  bodyFlint.connect('local', 1);
  for (let x = -1; x <= 4; x++) {
    for (let z = -1; z <= 1; z++) {
      bodyFlint.setBlock({ x, y: 63, z }, 'stone');
    }
  }
  bodyFlint.setBlock({ x: 2, y: 64, z: 0 }, 'gravel');
  const flintExec = bodyFlint.execute.bind(bodyFlint);
  const flintCtx = makeBodyCtx(bodyFlint);
  const flintMc = Object.fromEntries(
    ['observe', 'find', 'wait', 'look', 'control', 'move', 'equip', 'use', 'dig', 'attack', 'drop', 'window', 'say']
      .map((k) => [k, async (args) => {
        const r = await flintExec(`mc.${k}`, args, flintCtx);
        bodyFlint.collectNearbyDrops();
        return r;
      }])
  );
  const flintRes = await PLAYBOOK_MODULES.gather.run(
    { item: 'flint', target: 8, radius: 12 },
    { mc: flintMc, helpers: createHelpers(flintMc), checkpoint: (c) => c, emit: async () => {}, budget: { nearLimit: () => false } }
  );
  assert.equal(flintRes.status, 'escalate');
  assert.equal(flintRes.confirmed, 1);
  assert.equal(flintRes.remaining, 7);
  assert.equal(bodyFlint.count('flint'), 1);
  assert.equal(bodyFlint.blockAt({ x: 2, y: 64, z: 0 }), 'air');

  // Verify gravel in inventory or gravel-only drops never satisfy flint, and raw_iron never satisfies iron_ingot.
  const gravelOnlyMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 }, inventory: { gravel: 16, flint: 0, raw_iron: 10 }, emptySlots: 32 }),
    find: async () => [],
  };
  const flintShort = await PLAYBOOK_MODULES.gather.run(
    { item: 'flint', target: 8, radius: 12 },
    { mc: gravelOnlyMc, helpers: createHelpers(gravelOnlyMc), checkpoint: (c) => c, emit: async () => {}, budget: { nearLimit: () => false } }
  );
  assert.equal(flintShort.status, 'escalate');
  assert.equal(flintShort.confirmed, 0);
  assert.equal(flintShort.remaining, 8);

  const ingotShort = await PLAYBOOK_MODULES.gather.run(
    { item: 'iron_ingot', target: 4, radius: 12 },
    { mc: gravelOnlyMc, helpers: createHelpers(gravelOnlyMc), checkpoint: (c) => c, emit: async () => {}, budget: { nearLimit: () => false } }
  );
  assert.equal(ingotShort.status, 'escalate');
  assert.equal(ingotShort.confirmed, 0);
  assert.equal(ingotShort.remaining, 4);

  // 4. P1-6: bedrock-surrounded underfoot dig is skipped without calling mc.dig.
  const bodyUnderfoot = new FakeBodyAdapter({
    position: { x: 2.5, y: 65, z: 0.5 },
    inventory: { iron_pickaxe: 1 },
  });
  bodyUnderfoot.connect('local', 1);
  for (let x = 0; x <= 4; x++) {
    for (let z = -2; z <= 2; z++) {
      bodyUnderfoot.setBlock({ x, y: 63, z }, 'bedrock');
      bodyUnderfoot.setBlock({ x, y: 64, z }, 'bedrock');
    }
  }
  bodyUnderfoot.setBlock({ x: 2, y: 64, z: 0 }, 'coal_ore');
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    bodyUnderfoot.setBlock({ x: 2 + dx, y: 65, z: dz }, 'bedrock');
    bodyUnderfoot.setBlock({ x: 2 + dx, y: 66, z: dz }, 'bedrock');
  }
  const underfootDigs = [];
  const ufExec = bodyUnderfoot.execute.bind(bodyUnderfoot);
  const ufCtx = makeBodyCtx(bodyUnderfoot);
  const ufMc = Object.fromEntries(
    ['observe', 'find', 'wait', 'look', 'control', 'move', 'equip', 'use', 'dig', 'attack', 'drop', 'window', 'say']
      .map((k) => [k, async (args) => {
        if (k === 'dig') underfootDigs.push(args.pos);
        return await ufExec(`mc.${k}`, args, ufCtx);
      }])
  );
  const ufRes = await PLAYBOOK_MODULES.gather.run(
    { item: 'coal', net_gain: 1, radius: 12 },
    { mc: ufMc, helpers: createHelpers(ufMc), checkpoint: (c) => c, emit: async () => {}, budget: { nearLimit: () => false } }
  );
  assert.equal(ufRes.status, 'escalate');
  assert.equal(ufRes.reason, 'no_path');
  assert.equal(underfootDigs.length, 0);
  assert.equal(bodyUnderfoot.blockAt({ x: 2, y: 64, z: 0 }), 'coal_ore');

  // Also when a sidestep cell is open but mc.move fails to move off the underfoot column, abort without mc.dig.
  const sidestepFailDigs = [];
  const sidestepFailMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 2.5, y: 65, z: 0.5 }, inventory: { iron_pickaxe: 1 }, emptySlots: 35 };
      return {
        min: { x: -2, y: 63, z: -4 },
        max: { x: 6, y: 69, z: 4 },
        size: { x: 9, y: 7, z: 9 },
        palette: ['air', 'coal_ore', 'stone'],
        rle: [
          [2, 81], // y=63 stone
          [2, 40], [1, 1], [2, 40], // y=64 coal_ore at center (2,64,0)
          [0, 81 * 5], // y=65..69 air
        ],
        complete: true,
      };
    },
    find: async () => [{ pos: { x: 2, y: 64, z: 0 }, samplePos: { x: 2, y: 64, z: 0 }, block: 'coal_ore', count: 1, distance: 1 }],
    move: async ({ work }) => work ? workReached(work, { x: 2.5, y: 65, z: 0.5 }) :
      { status: 'blocked', reached: false, reason: 'no_stance', pos: { x: 2.5, y: 65, z: 0.5 }, dispatch: 'notSent', effects: 'confirmed' },
    dig: async (args) => {
      sidestepFailDigs.push(args);
      return { status: 'ok', broken: true, effects: 'confirmed' };
    },
  };
  const sidestepFailRes = await PLAYBOOK_MODULES.gather.run(
    { item: 'coal', net_gain: 1, radius: 12 },
    { mc: sidestepFailMc, helpers: createHelpers(sidestepFailMc), checkpoint: (c) => c, emit: async () => {}, budget: { nearLimit: () => false } }
  );
  assert.equal(sidestepFailRes.status, 'escalate');
  assert.equal(sidestepFailRes.reason, 'no_stance');
  assert.equal(sidestepFailDigs.length, 0);

  // 5. P1-8: follow rejects reached:false + gap distance:1.5 and forwards leash in follow & point modes.
  const followLeashMoves = [];
  const followGapMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 } }),
    find: async () => [{ id: 9, name: 'player', username: 'Alex', pos: { x: 4, y: 64, z: 0 } }],
    move: async (args) => {
      validateCapabilityArgs('mc.move', args);
      followLeashMoves.push(args);
      return { status: 'blocked', reached: false, distance: 1.5, reason: 'no_path', effects: 'confirmed' };
    },
    wait: async () => ({ status: 'ok', effects: 'confirmed' }),
  };
  const followGapRes = await PLAYBOOK_MODULES.travel.run(
    { mode: 'follow', follow: true, player: 'Alex', steps: 2, anchor: { x: 0, y: 64, z: 0 }, leash: 24 },
    { mc: followGapMc, helpers: createHelpers(followGapMc), budget: { nearLimit: () => false } }
  );
  assert.equal(followGapRes.status, 'escalate');
  assert.equal(followGapRes.reason, 'no_path');
  assert.equal(followGapRes.confirmed, 0);
  assert.deepEqual(followLeashMoves[0].leash, { pos: { x: 0, y: 64, z: 0 }, radius: 24 });

  const pointLeashMoves = [];
  let pointLeashPos = { x: 0, y: 64, z: 0 };
  const pointLeashMc = {
    observe: async () => ({ pos: pointLeashPos }),
    move: async (args) => {
      validateCapabilityArgs('mc.move', args);
      pointLeashMoves.push(args);
      pointLeashPos = args.to;
      return { status: 'ok', reached: true, pos: args.to, distance: 0, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
    },
  };
  const pointLeashRes = await PLAYBOOK_MODULES.travel.run(
    { to: { x: 12, y: 64, z: 0 }, anchor: { x: -10, y: 64, z: 0 }, leash: 30 },
    { mc: pointLeashMc, helpers: createHelpers(pointLeashMc), budget: { nearLimit: () => false } }
  );
  assert.equal(pointLeashRes.status, 'ok');
  assert.deepEqual(pointLeashMoves[0].leash, { pos: { x: -10, y: 64, z: 0 }, radius: 30 });

  // 6. P1-9: transfer & produce abort on window { id, generation } mismatch with fenced close and no move.
  const mismatchStashCalls = [];
  const mismatchStashMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: { iron_ingot: 4 }, emptySlots: 30 };
      return {
        id: 9,
        isPlayerInventory: false,
        inventoryStart: 27,
        windowGeneration: 4,
        containerSlots: [],
        playerSlots: [{ slot: 9, name: 'iron_ingot', count: 4 }],
      };
    },
    find: async () => [{ block: 'chest', pos: { x: 1, y: 64, z: 0 }, distance: 1 }],
    use: async () => ({ status: 'ok', window: { id: 5, generation: 2 }, effects: 'confirmed' }),
    window: async (args) => {
      validateCapabilityArgs('mc.window', args);
      mismatchStashCalls.push(args);
      return { status: 'ok', effects: 'confirmed' };
    },
  };
  const mismatchStashRes = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'stash', item: 'iron_ingot', count: 4 },
    { mc: mismatchStashMc, helpers: createHelpers(mismatchStashMc), budget: { nearLimit: () => false } }
  );
  assert.equal(mismatchStashRes.status, 'escalate');
  assert.equal(mismatchStashRes.reason, 'window_mismatch');
  assert.equal(mismatchStashRes.confirmed, 0);
  assert.deepEqual(mismatchStashCalls, [{ action: 'close', windowId: 5, generation: 2 }]);

  const mismatchProduceCalls = [];
  const mismatchProduceMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: { raw_iron: 2, coal: 1 } };
      if (what === 'blocks') return { blocks: [{ pos: { x: 1, y: 63, z: 0 }, state: 'known', block: 'stone' }] };
      return {
        id: 8,
        isPlayerInventory: false,
        inventoryStart: 3,
        windowGeneration: 1,
        containerSlots: [],
        playerSlots: [{ slot: 36, name: 'raw_iron', count: 2 }],
      };
    },
    find: async () => [{ block: 'furnace', pos: { x: 1, y: 64, z: 0 }, distance: 1 }],
    use: async () => ({ status: 'ok', window: { id: 7, generation: 3 }, effects: 'confirmed' }),
    window: async (args) => {
      validateCapabilityArgs('mc.window', args);
      mismatchProduceCalls.push(args);
      return { status: 'ok', effects: 'confirmed' };
    },
  };
  const mismatchProduceRes = await PLAYBOOK_MODULES.produce.run(
    { method: 'smelt', input: 'raw_iron', output: 'iron_ingot', count: 2 },
    { mc: mismatchProduceMc, helpers: createHelpers(mismatchProduceMc), budget: { nearLimit: () => false } }
  );
  assert.equal(mismatchProduceRes.status, 'escalate');
  assert.equal(mismatchProduceRes.reason, 'window_mismatch');
  assert.equal(mismatchProduceRes.confirmed, 0);
  assert.deepEqual(mismatchProduceCalls, [{ action: 'close', windowId: 7, generation: 3 }]);

  // 7. P1-10: smelt partial quickMove credits confirmed delta 1 (not 8) from changedSlots.
  const partialSmeltCalls = [];
  const partialSmeltMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: {} };
      if (what === 'blocks') return { blocks: [{ pos: { x: 1, y: 63, z: 0 }, state: 'known', block: 'stone' }] };
      return {
        id: 7,
        isPlayerInventory: false,
        inventoryStart: 3,
        windowGeneration: 1,
        properties: { 0: 200 },
        containerSlots: [
          { slot: 0, name: 'raw_iron', count: 8 },
          { slot: 1, name: 'coal', count: 1 },
          { slot: 2, name: 'iron_ingot', count: 8 },
        ],
        playerSlots: [],
      };
    },
    find: async () => [{ block: 'furnace', pos: { x: 1, y: 64, z: 0 }, distance: 1 }],
    use: async () => ({ status: 'ok', window: { id: 7, generation: 1 }, effects: 'confirmed' }),
    wait: async () => ({ status: 'ok', effects: 'confirmed' }),
    window: async (args) => {
      validateCapabilityArgs('mc.window', args);
      partialSmeltCalls.push(args);
      if (args.action === 'quickMove') {
        return {
          status: 'ok',
          action: 'quickMove',
          slot: 2,
          changedSlots: [{
            slot: 2,
            before: { name: 'iron_ingot', count: 8 },
            after: { name: 'iron_ingot', count: 7 },
            countDelta: -1,
          }],
          effects: 'confirmed',
        };
      }
      return { status: 'ok', effects: 'confirmed' };
    },
  };
  const partialSmeltRes = await PLAYBOOK_MODULES.produce.run(
    { method: 'smelt', input: 'raw_iron', output: 'iron_ingot', count: 8, maxPolls: 4, pollMs: 1 },
    { mc: partialSmeltMc, helpers: createHelpers(partialSmeltMc), budget: { nearLimit: () => false } }
  );
  assert.equal(partialSmeltRes.status, 'checkpoint');
  assert.equal(partialSmeltRes.confirmed, 1);
  assert.equal(partialSmeltRes.remaining, 7);
  assert.deepEqual(partialSmeltCalls, [
    { action: 'quickMove', slot: 2, windowId: 7, generation: 1 },
    { action: 'close', windowId: 7, generation: 1 },
  ]);

  // 8. P2-3a: top-level throw in unrelated tend.js override still lets survey initialize and run via lib.run('survey').
  const p23Dir = mkdtempSync(join(tmpdir(), 'gemini-ovo-p23a-'));
  t.after(() => rmSync(p23Dir, { recursive: true, force: true }));
  writeFileSync(join(p23Dir, 'tend.js'), `
    throw new Error('tend top-level failure');
    export async function run() { return { status: 'ok' }; }
  `, 'utf8');
  const rt = loadPlaybookRuntime({ overrideDir: p23Dir });
  const vmLib = runInNewContext(rt.preloadCode);
  const surveyMockMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 }, health: 20, food: 20, inventory: {}, emptySlots: 36 }),
    find: async () => [],
  };
  const vmSurvey = await vmLib.run('survey', { targets: ['iron'], radius: 16 }, { mc: surveyMockMc });
  assert.equal(vmSurvey.status, 'ok');
  assert.equal(vmSurvey.playbook, 'survey');
  await assert.rejects(() => vmLib.run('tend', {}, { mc: surveyMockMc }), /tend top-level failure/);

  const p23Runner = new ScriptRunner({ wallMs: 5000, overrideDir: p23Dir });
  t.after(() => p23Runner.close());
  const runnerSurvey = await p23Runner.run(
    { playbook: 'survey', params: { targets: ['iron'], radius: 16 } },
    async (id) => (id === 'mc.observe' ? { pos: { x: 0, y: 64, z: 0 }, health: 20, food: 20, inventory: {}, emptySlots: 36 } : [])
  );
  assert.equal(runnerSurvey.state, 'ok', JSON.stringify(runnerSurvey.error));
  assert.equal(runnerSurvey.returned.status, 'ok');
});

test('W3-2 helpers: decodeBox set/merge, 2-tall standable findReachableAir, retryOnReflexPause, and narrate', async () => {
  // 1. decodeBox set() & merge()
  const baseBox = {
    min: { x: 0, y: 63, z: 0 },
    max: { x: 4, y: 66, z: 2 },
    size: { x: 5, y: 4, z: 3 },
    palette: ['stone', 'air'],
    rle: [[0, 15], [1, 45]],
    complete: true,
  };
  const grid = decodeBox(baseBox);
  assert.equal(grid.at(2, 64, 1), 'air');
  assert.equal(grid.set(2, 64, 1, 'iron_ore'), true);
  assert.equal(grid.at(2, 64, 1), 'iron_ore');
  assert.equal(grid.set(99, 64, 1, 'stone'), false);

  const patchGrid = decodeBox({
    min: { x: 2, y: 64, z: 1 },
    max: { x: 3, y: 64, z: 1 },
    size: { x: 2, y: 1, z: 1 },
    palette: ['lava', 'diamond_ore'],
    rle: [[0, 1], [1, 1]],
    complete: true,
  });
  const mergedCount = grid.merge(patchGrid);
  assert.equal(mergedCount, 2);
  assert.equal(grid.at(2, 64, 1), 'lava');
  assert.equal(grid.at(3, 64, 1), 'diamond_ore');

  // 2. 2-tall standable findReachableAir: blocks sealed 1-high cracks, allows 1-block-deep pockets <= 4.2m
  const crackGrid = decodeBox({
    min: { x: 0, y: 63, z: 0 },
    max: { x: 5, y: 66, z: 0 },
    size: { x: 6, y: 4, z: 1 },
    palette: ['stone', 'air', 'iron_ore'],
    rle: [
      [0, 6], // y=63 solid floor
      [1, 5], [2, 1], // y=64: x=0..4 air, x=5 iron_ore
      [1, 1], [0, 2], [1, 3], // y=65: x=0 air, x=1..2 stone (1-high crack!), x=3..5 air (cavern behind)
      [0, 6], // y=66 ceiling
    ],
    complete: true,
  });
  const air = findReachableAir(crackGrid, { x: 0.5, y: 64, z: 0.5 });
  assert.equal(air.has('0,64,0'), true);
  assert.equal(air.has('0,65,0'), true);
  assert.equal(air.has('1,64,0'), true); // 1-block-deep pocket adjacent to standable (0,64,0) within 4.2m
  assert.equal(air.has('2,64,0'), false); // depth 2 inside 1-high crack MUST NOT flood
  assert.equal(air.has('3,64,0'), false); // sealed cavern behind 1-high crack MUST NOT flood
  assert.equal(air.has('4,64,0'), false);

  // findPeelChain cannot walk at cost 0 through the sealed 1-high crack to reach (5,64,0): must peel (1,65,0) & (2,65,0) first.
  const chain = findPeelChain(crackGrid, { x: 0.5, y: 64, z: 0.5 }, air, 5, 64, 0);
  assert.ok(chain.length >= 2, `Expected peel chain to break ceiling/wall, got ${JSON.stringify(chain)}`);
  assert.deepEqual(chain[0], { x: 1, y: 65, z: 0 });
  assert.deepEqual(chain[chain.length - 1], { x: 5, y: 64, z: 0 });

  // 3. retryOnReflexPause retries dry paused_by_reflex, NEVER retries effects === 'unknown'
  let reflexCalls = 0;
  let observeCalls = 0;
  const reflexHelpers = createHelpers({
    observe: async () => { observeCalls++; return { pos: { x: 0, y: 64, z: 0 } }; },
    wait: async () => ({ status: 'ok', effects: 'confirmed' }),
  });
  const reflexOk = await reflexHelpers.retryOnReflexPause(async () => {
    reflexCalls++;
    return reflexCalls < 3
      ? { status: 'blocked', reason: 'paused_by_reflex', effects: 'confirmed' }
      : { status: 'ok', effects: 'confirmed' };
  }, { waitMs: 1 });
  assert.equal(reflexOk.status, 'ok');
  assert.equal(reflexCalls, 3);
  assert.equal(observeCalls, 0, 'a dry reflex retry does not read state on behalf of the caller');

  let unknownCalls = 0;
  const reflexUnknown = await reflexHelpers.retryOnReflexPause(async () => {
    unknownCalls++;
    return { status: 'blocked', reason: 'paused_by_reflex', effects: 'unknown' };
  }, { waitMs: 1 });
  assert.equal(reflexUnknown.effects, 'unknown');
  assert.equal(unknownCalls, 1);

  // 4. narrate respects silent:true & 12s cooldown
  const emitted = [];
  const narCtx = { emit: async (t) => { emitted.push(t); return { status: 'ok' }; } };
  const narHelpers = createHelpers(null);
  await narHelpers.narrate(narCtx, 'test', '静默消息', { silent: true });
  assert.equal(emitted.length, 0);
  await narHelpers.narrate(narCtx, 'test', `发现${narHelpers.formatItemZh('iron_ore')}`);
  await narHelpers.narrate(narCtx, 'test', '冷却期内不应发送');
  assert.equal(emitted.length, 1);
  assert.match(emitted[0], /铁矿石/);
});

test('W3-2 sustain: rest Nether/End safety, 16-color #beds, sleep verify, gear 4-stage acquire, blocked equip, minHealth, stems', async () => {
  // 1. P0 Nether & End safety: 0 mc.use calls
  for (const dim of ['the_nether', 'the_end']) {
    let bedUseCalls = 0;
    const unsafeMc = {
      observe: async () => ({ pos: { x: 0, y: 64, z: 0 }, dimension: dim, bedWorks: false, health: 20, food: 20, inventory: {} }),
      find: async () => [{ block: 'red_bed', pos: { x: 1, y: 64, z: 0 } }],
      use: async () => { bedUseCalls++; return { status: 'ok', effects: 'confirmed' }; },
    };
    const res = await PLAYBOOK_MODULES.sustain.run(
      { needs: ['rest'] },
      { mc: unsafeMc, helpers: createHelpers(unsafeMc), budget: { nearLimit: () => false } }
    );
    assert.equal(res.status, 'escalate');
    assert.equal(res.reason, 'bed_unsafe_dimension');
    assert.equal(bedUseCalls, 0);
  }

  // 2. 16-color #beds search + sleep verification (daytime rejects, monsters reject, isSleeping/dawn confirms)
  const bedFindArgs = [];
  let sleepState = { isSleeping: false, dayPhase: 'day', weather: 'clear', hostiles: [] };
  const bedMc = {
    observe: async () => ({
      pos: { x: 0, y: 64, z: 0 },
      dimension: 'overworld',
      bedWorks: true,
      isSleeping: sleepState.isSleeping,
      env: { dayPhase: sleepState.dayPhase, weather: sleepState.weather },
      time: { isDay: sleepState.dayPhase === 'day' },
      health: 20,
      food: 20,
      inventory: {},
    }),
    find: async (args) => {
      bedFindArgs.push(args);
      if (args.kind === 'blocks') return [{ block: 'magenta_bed', pos: { x: 2, y: 64, z: 0 } }];
      if (args.kind === 'entities' && args.category === 'hostile') return sleepState.hostiles;
      return [];
    },
    use: async () => ({ status: 'ok', effects: 'confirmed' }),
    wait: async () => ({ status: 'ok', effects: 'confirmed' }),
  };

  // Daytime click -> must NOT fake ok
  const dayRes = await PLAYBOOK_MODULES.sustain.run(
    { needs: ['rest'], sleepWaitMs: 1 },
    { mc: bedMc, helpers: createHelpers(bedMc), budget: { nearLimit: () => false } }
  );
  assert.equal(dayRes.status, 'escalate');
  assert.equal(dayRes.reason, 'not_night_or_thunder');
  assert.equal(bedFindArgs[0].name, '#beds');

  // Night with monsters nearby -> monsters_nearby
  sleepState = { isSleeping: false, dayPhase: 'night', weather: 'clear', hostiles: [{ id: 5, name: 'zombie' }] };
  const mobRes = await PLAYBOOK_MODULES.sustain.run(
    { needs: ['rest'], sleepWaitMs: 1 },
    { mc: bedMc, helpers: createHelpers(bedMc), budget: { nearLimit: () => false } }
  );
  assert.equal(mobRes.status, 'escalate');
  assert.equal(mobRes.reason, 'monsters_nearby');

  // Night with isSleeping confirmed -> ok
  sleepState = { isSleeping: true, dayPhase: 'night', weather: 'clear', hostiles: [] };
  const sleepOk = await PLAYBOOK_MODULES.sustain.run(
    { needs: ['rest'], sleepWaitMs: 1 },
    { mc: bedMc, helpers: createHelpers(bedMc), budget: { nearLimit: () => false } }
  );
  assert.equal(sleepOk.status, 'ok');

  // 3. 4-stage gear readiness: inv -> drop -> remembered/blind chest (skipping double-chest partner) -> craft
  const inv = { stone_pickaxe: 1 };
  const eq = { hand: null, offhand: null, head: null, torso: null, legs: null, feet: null };
  let dropPicked = false;
  const chestContents = new Map([
    ['3,64,0', [{ slot: 0, name: 'iron_chestplate', count: 1 }, { slot: 1, name: 'iron_sword', count: 1 }]],
    ['5,64,0', [{ slot: 0, name: 'shield', count: 1 }]],
  ]);
  const openedChests = [];
  let activeChestKey = null;
  const gearMc = {
    observe: async ({ what }) => {
      if (what === 'state') {
        return { pos: { x: 0.5, y: 64, z: 0.5 }, health: 20, food: 20, inventory: { ...inv }, equipment: { ...eq }, emptySlots: 30 };
      }
      if (what === 'containers') {
        return {
          containers: [{
            pos: { x: 3, y: 64, z: 0 },
            partnerPos: { x: 4, y: 64, z: 0 },
            containerType: 'chest',
            stale: false,
            items: chestContents.get('3,64,0') ?? [],
          }],
        };
      }
      if (what === 'window') {
        return {
          id: 4,
          isPlayerInventory: false,
          inventoryStart: activeChestKey === '3,64,0' ? 54 : 27,
          ...(activeChestKey === '3,64,0' ? { partnerPos: { x: 4, y: 64, z: 0 } } : {}),
          windowGeneration: 1,
          containerSlots: [...(chestContents.get(activeChestKey) ?? [])],
          playerSlots: [],
        };
      }
      return { blocks: [] };
    },
    find: async ({ kind }) => {
      if (kind === 'drops') {
        return dropPicked ? [] : [{ id: 88, item: 'iron_pickaxe', pos: { x: 2, y: 64, z: 0 }, distance: 1.5 }];
      }
      if (kind === 'blocks') {
        return [
          { block: 'chest', pos: { x: 3, y: 64, z: 0 }, distance: 2.5 },
          { block: 'chest', pos: { x: 4, y: 64, z: 0 }, distance: 3.5 }, // double chest partner - MUST BE SKIPPED!
          { block: 'chest', pos: { x: 5, y: 64, z: 0 }, distance: 4.5 },
        ];
      }
      return { recipes: [] };
    },
    move: async (args) => {
      if (args.entityId === 88) {
        dropPicked = true;
        inv.iron_pickaxe = 1;
      }
      return { status: 'ok', reached: true, pos: { x: 2, y: 64, z: 0 }, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
    },
    use: async (args) => {
      const k = `${args.aim.pos.x},${args.aim.pos.y},${args.aim.pos.z}`;
      openedChests.push(k);
      activeChestKey = k;
      return {
        status: 'ok',
        window: {
          id: 4,
          generation: 1,
          ...(k === '3,64,0' ? { partnerPos: { x: 4, y: 64, z: 0 } } : {}),
        },
        effects: 'confirmed',
      };
    },
    window: async (args) => {
      if (args.action === 'quickMove') {
        const list = chestContents.get(activeChestKey) ?? [];
        const idx = list.findIndex((s) => s.slot === args.slot);
        if (idx >= 0) {
          const [taken] = list.splice(idx, 1);
          inv[taken.name] = (inv[taken.name] ?? 0) + taken.count;
          return { status: 'ok', count: taken.count, effects: 'confirmed' };
        }
      }
      return { status: 'ok', effects: 'confirmed' };
    },
    equip: async ({ item, destination }) => {
      if (!inv[item]) return { status: 'blocked', equipped: false, reason: 'missing_item', effects: 'confirmed' };
      eq[destination === 'off-hand' ? 'offhand' : destination] = item;
      return { status: 'ok', equipped: true, effects: 'confirmed' };
    },
    wait: async () => ({ status: 'ok', effects: 'confirmed' }),
  };

  // minToolTier: 3 must NOT settle for stone_pickaxe; picks up iron_pickaxe drop via entityId!
  const toolTierRes = await PLAYBOOK_MODULES.sustain.run(
    { needs: ['tool', 'gear'], minToolTier: 3 },
    { mc: gearMc, helpers: createHelpers(gearMc), budget: { nearLimit: () => false } }
  );
  assert.equal(toolTierRes.status, 'ok', JSON.stringify(toolTierRes));
  assert.equal(eq.torso, 'iron_chestplate');
  assert.equal(eq.hand, 'iron_sword'); // weapon equipped after tool
  assert.equal(eq.offhand, 'shield');
  assert.equal(inv.iron_pickaxe, 1);
  assert.equal(openedChests.includes('4,64,0'), false, 'Double chest partner must be skipped');

  // 4. Blocked mc.equip must NOT fake ok; unknown effects must escalate fatally
  const blockedEquipMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 }, health: 20, food: 20, inventory: { iron_pickaxe: 1 }, equipment: {} }),
    equip: async () => ({ status: 'blocked', equipped: false, reason: 'slot_locked', effects: 'confirmed' }),
  };
  const blockedEqRes = await PLAYBOOK_MODULES.sustain.run(
    { needs: ['tool'], toolItem: 'iron_pickaxe' },
    { mc: blockedEquipMc, helpers: createHelpers(blockedEquipMc), budget: { nearLimit: () => false } }
  );
  assert.equal(blockedEqRes.status, 'escalate');
  assert.equal(blockedEqRes.reason, 'slot_locked');

  // 5. minHealth enforcement: health=5, food=19 (nothing to eat) -> must escalate low_health (NOT fake ok)
  const lowHealthMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 }, health: 5, food: 19, inventory: {}, equipment: {} }),
  };
  const lowHealthRes = await PLAYBOOK_MODULES.sustain.run(
    { needs: ['food'], minFood: 14, minHealth: 12 },
    { mc: lowHealthMc, helpers: createHelpers(lowHealthMc), budget: { nearLimit: () => false } }
  );
  assert.equal(lowHealthRes.status, 'escalate');
  assert.equal(lowHealthRes.reason, 'low_health');

  // 6. Non-oak stems (crimson_stem -> crimson_planks) supported in LOG_TO_PLANKS
  let stemInv = { crimson_stem: 1, cobblestone: 3 };
  const craftedSteps = [];
  const stemMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, health: 20, food: 20, inventory: { ...stemInv }, equipment: {} };
      return { blocks: [] };
    },
    find: async ({ kind, name }) => {
      if (kind === 'blocks') return [{ block: 'crafting_table', pos: { x: 1, y: 64, z: 0 } }];
      if (kind === 'recipes' && name === 'stone_pickaxe') {
        if ((stemInv.stick ?? 0) >= 2 && (stemInv.cobblestone ?? 0) >= 3) {
          return { recipes: [{ item: 'stone_pickaxe', requiresTable: true, ingredients: { stick: 2, cobblestone: 3 } }] };
        }
        return { recipes: [] };
      }
      return [];
    },
    window: async (args) => {
      craftedSteps.push(args.item);
      if (args.item === 'crimson_planks') { stemInv.crimson_stem--; stemInv.crimson_planks = 4; }
      if (args.item === 'stick') { stemInv.crimson_planks -= 2; stemInv.stick = 4; }
      if (args.item === 'stone_pickaxe') { stemInv.stick -= 2; stemInv.cobblestone -= 3; stemInv.stone_pickaxe = 1; }
      return { status: 'ok', crafted: 1, effects: 'confirmed' };
    },
    equip: async () => ({ status: 'ok', equipped: true, effects: 'confirmed' }),
  };
  const stemRes = await PLAYBOOK_MODULES.sustain.run(
    { needs: ['tool'], toolItem: 'stone_pickaxe', allowChestSearch: false },
    { mc: stemMc, helpers: createHelpers(stemMc), budget: { nearLimit: () => false } }
  );
  assert.equal(stemRes.status, 'ok');
  assert.deepEqual(craftedSteps, ['crimson_planks', 'stick', 'stone_pickaxe']);
});

test('W3-2 gather: needed_tool/minToolTier, bookState checkpoint restore, entityId drop sweep, eatIfNeeded fatal, full 64-stack bag', async () => {
  // 1. Pre-check needs_tool emits needed_tool + minToolTier
  const noIronPickMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 }, inventory: { stone_pickaxe: 1 }, equipment: {}, emptySlots: 35 }),
  };
  const needToolRes = await PLAYBOOK_MODULES.gather.run(
    { item: 'diamond', net_gain: 1 },
    { mc: noIronPickMc, helpers: createHelpers(noIronPickMc), budget: { nearLimit: () => false } }
  );
  assert.equal(needToolRes.status, 'escalate');
  assert.equal(needToolRes.reason, 'needs_tool');
  assert.equal(needToolRes.needed_tool, 'iron_pickaxe');
  assert.equal(needToolRes.minToolTier, 3);

  // 2. Full 64-stack deadlock fix: 0 emptySlots + 64 cobblestone (no headroom!) -> immediate inventory_full
  let fullBagFindCalled = false;
  const fullBagMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: { cobblestone: 64, iron_pickaxe: 1 }, emptySlots: 0 };
      return { id: 0, isPlayerInventory: true, playerSlots: [{ slot: 9, name: 'cobblestone', count: 64, maxStackSize: 64 }] };
    },
    find: async () => { fullBagFindCalled = true; return []; },
  };
  const fullBagRes = await PLAYBOOK_MODULES.gather.run(
    { item: 'cobblestone', net_gain: 8 },
    { mc: fullBagMc, helpers: createHelpers(fullBagMc), budget: { nearLimit: () => false } }
  );
  assert.equal(fullBagRes.status, 'escalate');
  assert.equal(fullBagRes.reason, 'inventory_full');
  assert.equal(fullBagFindCalled, false);

  // 3. eatIfNeeded fatal escalates immediately
  const eatFatalMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 }, food: 6, inventory: { bread: 2, iron_pickaxe: 1 }, emptySlots: 30 }),
    equip: async () => ({ status: 'ok', equipped: true, effects: 'confirmed' }),
    use: async () => ({ status: 'blocked', effects: 'unknown' }),
  };
  const eatFatalRes = await PLAYBOOK_MODULES.gather.run(
    { item: 'coal', net_gain: 1 },
    { mc: eatFatalMc, helpers: createHelpers(eatFatalMc), budget: { nearLimit: () => false } }
  );
  assert.equal(eatFatalRes.status, 'escalate');
  assert.equal(eatFatalRes.reason, 'unconfirmed_effect');

  // 4. bookState restore skips previously failed cluster + entityId drop sweep
  const dropMoveArgs = [];
  let rawIronCount = 0;
  let dugCoal = false;
  const resumeMc = {
    observe: async ({ what, positions }) => {
      if (what === 'state') {
        return { pos: { x: 0.5, y: 64, z: 0.5 }, food: 20, inventory: { stone_pickaxe: 1, raw_iron: rawIronCount }, emptySlots: 30 };
      }
      if (what === 'window') return { playerSlots: [{ slot: 36, name: 'stone_pickaxe' }] };
      assert.equal(what, 'blocks');
      return knownBlocks(positions, (p) => coordKey(p) === '2,64,0' ? 'iron_ore' : 'air');
    },
    find: async ({ kind }) => {
      if (kind === 'blocks') {
        return [
          { block: 'iron_ore', pos: { x: 10, y: 64, z: 0 }, samplePos: { x: 10, y: 64, z: 0 }, count: 1, distance: 10 },
          { block: 'iron_ore', pos: { x: 2, y: 64, z: 0 }, samplePos: { x: 2, y: 64, z: 0 }, count: 1, distance: 2 },
        ];
      }
      if (kind === 'drops' && dugCoal && rawIronCount === 0) {
        return [{ id: 777, item: 'raw_iron', pos: { x: 2.5, y: 64, z: 0.5 }, distance: 2 }];
      }
      return [];
    },
    dig: async () => {
      dugCoal = true;
      return { status: 'ok', broken: true, effects: 'confirmed' };
    },
    move: async (args) => {
      validateCapabilityArgs('mc.move', args);
      dropMoveArgs.push(args);
      if (args.entityId === 777) rawIronCount = 1;
      return args.work ? workReached(args.work, { x: 1.5, y: 64, z: 0.5 }) :
        { status: 'ok', collected: true, reached: true, pos: { x: 2, y: 64, z: 0 }, effects: 'confirmed' };
    },
    wait: async () => ({ status: 'ok', effects: 'confirmed' }),
  };
  const resumeRes = await PLAYBOOK_MODULES.gather.run(
    { item: 'raw_iron', net_gain: 1, radius: 16 },
    {
      mc: resumeMc,
      helpers: createHelpers(resumeMc),
      budget: { nearLimit: () => false },
      runtimeCtx: { checkpoint: { bookState: { failedClusters: ['10,64,0'], failedDropIds: [555], blocksBrokenUsed: 2 } } },
    }
  );
  assert.equal(resumeRes.status, 'ok');
  assert.equal(dropMoveArgs.some((a) => a.entityId === 777), true, 'sweepDrops must call mc.move({ entityId })');
  assert.equal(resumeRes.bookState.blocksBrokenUsed, 3);
  assert.equal(resumeRes.bookState.failedClusters.includes('10,64,0'), true);
});

test('W3-2 travel & moveSegmented: timeoutMs forward, range:16 clamp, player category, hop_limit no false arrival, terrain snap', async () => {
  // 1. range:16 clamps mc.move range <= 8 and forwards timeoutMs
  const travelCalls = [];
  let range16Pos = { x: 0, y: 64, z: 0 };
  const range16Mc = {
    observe: async () => ({ pos: range16Pos }),
    move: async (args) => {
      validateCapabilityArgs('mc.move', args);
      travelCalls.push(args);
      range16Pos = { x: 30, y: 64, z: 0 };
      return { status: 'ok', reached: true, pos: { x: 30, y: 64, z: 0 }, distance: 0, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
    },
  };
  const r16Res = await PLAYBOOK_MODULES.travel.run(
    { to: { x: 40, y: 64, z: 0 }, range: 16, timeoutMs: 45_000, segmentDist: 20 },
    { mc: range16Mc, helpers: createHelpers(range16Mc), budget: { nearLimit: () => false } }
  );
  assert.equal(r16Res.status, 'ok');
  assert.ok(travelCalls.every((c) => c.range <= 8));
  assert.ok(travelCalls[0].timeoutMs > 30_000 && travelCalls[0].timeoutMs <= 45_000);

  // Already within range:16 -> immediate ok with 0 mc.move calls
  travelCalls.length = 0;
  range16Pos = { x: 0, y: 64, z: 0 };
  const alreadyWithin = await PLAYBOOK_MODULES.travel.run(
    { to: { x: 10, y: 64, z: 0 }, range: 16 },
    { mc: range16Mc, helpers: createHelpers(range16Mc), budget: { nearLimit: () => false } }
  );
  assert.equal(alreadyWithin.status, 'ok');
  assert.equal(travelCalls.length, 0);

  // 2. player lookup passes category: 'player'
  const findPlayerArgs = [];
  const playerMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 } }),
    find: async (args) => {
      findPlayerArgs.push(args);
      return [{ id: 42, username: 'Steve', pos: { x: 6, y: 64, z: 0 } }];
    },
    move: async (args) => {
      validateCapabilityArgs('mc.move', args);
      return { status: 'ok', reached: true, pos: { x: 5, y: 64, z: 0 }, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
    },
  };
  const pRes = await PLAYBOOK_MODULES.travel.run(
    { player: 'Steve' },
    { mc: playerMc, helpers: createHelpers(playerMc), budget: { nearLimit: () => false } }
  );
  assert.equal(pRes.status, 'ok');
  assert.equal(findPlayerArgs[0].category, 'player');

  // 3. Hop exhaustion NEVER fakes arrival with intermediate reached:true, reports real attempts (not hardcoded 2!)
  let hopCalls = 0;
  const stuckHopMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 } }),
    move: async () => {
      hopCalls++;
      // Moves only 1m per hop while claiming reached:true on intermediate hop
      return { status: 'ok', reached: true, pos: { x: hopCalls, y: 64, z: 0 }, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
    },
  };
  const hopFail = await PLAYBOOK_MODULES.travel.run(
    { to: { x: 50, y: 64, z: 0 }, segmentDist: 20, range: 2 },
    { mc: stuckHopMc, helpers: createHelpers(stuckHopMc), budget: { nearLimit: () => false } }
  );
  assert.equal(hopFail.status, 'escalate');
  assert.equal(hopFail.reason, 'hop_limit');
  assert.equal(hopFail.attempts, hopCalls);
  assert.ok(hopFail.attempts > 2);

  // 4. Terrain-snapped intermediate waypoint snaps wy to hill surface at y=70 (instead of y=64 inside hill)
  const snapMoves = [];
  const hillMc = {
    observe: async ({ what, min, max }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 } };
      // 3x25x3 box around x=20: stone up to y=69, air at y>=70
      const sx = max.x - min.x + 1;
      const sy = max.y - min.y + 1;
      const sz = max.z - min.z + 1;
      const rle = [];
      for (let y = min.y; y <= max.y; y++) {
        rle.push([y <= 69 ? 0 : 1, sx * sz]);
      }
      return { min, max, size: { x: sx, y: sy, z: sz }, palette: ['stone', 'air'], rle, complete: true };
    },
    move: async (args) => {
      snapMoves.push(args);
      return { status: 'ok', reached: true, pos: args.to, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
    },
  };
  const hillRes = await createHelpers(hillMc).moveSegmented({ x: 40, y: 64, z: 0 }, { segmentDist: 20 });
  assert.equal(hillRes.reached, true);
  assert.equal(snapMoves[0].to.y, 70);
});

test('W3-2 produce: compatible furnaces, charcoal any log, fuelUnitsFor + immediate no_fuel, adaptive polling', async () => {
  // 1. Compatible furnace filtering: iron_ingot must skip smoker, beef must skip blast_furnace
  const findCalls = [];
  const incompatMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 }, inventory: { raw_iron: 4, coal: 1 } }),
    find: async (args) => {
      findCalls.push(args);
      return [{ block: 'smoker', pos: { x: 1, y: 64, z: 0 }, distance: 1 }];
    },
  };
  const badStationRes = await PLAYBOOK_MODULES.produce.run(
    { method: 'smelt', item: 'iron_ingot', count: 4 },
    { mc: incompatMc, helpers: createHelpers(incompatMc), budget: { nearLimit: () => false } }
  );
  assert.equal(badStationRes.status, 'escalate');
  assert.equal(badStationRes.reason, 'incompatible_furnace');
  assert.deepEqual(findCalls[0].names, ['blast_furnace', 'furnace']);

  // 2. Charcoal accepts spruce_log + fuelUnitsFor calculates exact stick/planks count + immediate no_fuel
  let waitCallsNoFuel = 0;
  const noFuelMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: { spruce_log: 2 } };
      if (what === 'blocks') return { blocks: [{ pos: { x: 1, y: 63, z: 0 }, state: 'known', block: 'stone' }] };
      return {
        id: 3,
        isPlayerInventory: false,
        inventoryStart: 3,
        windowGeneration: 1,
        properties: { 0: 0 },
        containerSlots: [],
        playerSlots: [{ slot: 9, name: 'spruce_log', count: 2 }],
      };
    },
    find: async () => [{ block: 'furnace', pos: { x: 1, y: 64, z: 0 }, distance: 1 }],
    use: async () => ({ status: 'ok', window: { id: 3, generation: 1 }, effects: 'confirmed' }),
    wait: async () => { waitCallsNoFuel++; return { status: 'ok', effects: 'confirmed' }; },
    window: async () => ({ status: 'ok', effects: 'confirmed' }),
  };
  const noFuelRes = await PLAYBOOK_MODULES.produce.run(
    { method: 'smelt', item: 'charcoal', count: 2 },
    { mc: noFuelMc, helpers: createHelpers(noFuelMc), budget: { nearLimit: () => false } }
  );
  assert.equal(noFuelRes.status, 'escalate');
  assert.equal(noFuelRes.reason, 'no_fuel');
  assert.equal(waitCallsNoFuel, 0, 'Unlit furnace with no fuel must escalate immediately without polling');

  // 3. Exact fuelUnitsFor(oak_planks = 1.5): 6 smelts -> ceil(6 / 1.5) = 4 planks
  const plankFuelMoves = [];
  let smeltPollIdx = 0;
  const plankFuelMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: { raw_iron: 6, oak_planks: 10 } };
      if (what === 'blocks') return { blocks: [{ pos: { x: 1, y: 63, z: 0 }, state: 'known', block: 'stone' }] };
      smeltPollIdx++;
      return {
        id: 4,
        isPlayerInventory: false,
        inventoryStart: 3,
        windowGeneration: 1,
        properties: { 0: smeltPollIdx > 1 ? 200 : 0 },
        containerSlots: smeltPollIdx >= 3 ? [{ slot: 2, name: 'iron_ingot', count: 6 }] : [],
        playerSlots: [
          { slot: 9, name: 'raw_iron', count: 6 },
          { slot: 10, name: 'oak_planks', count: 10 },
        ],
      };
    },
    find: async () => [{ block: 'furnace', pos: { x: 1, y: 64, z: 0 }, distance: 1 }],
    use: async () => ({ status: 'ok', window: { id: 4, generation: 1 }, effects: 'confirmed' }),
    wait: async () => ({ status: 'ok', effects: 'confirmed' }),
    window: async (args) => {
      plankFuelMoves.push(args);
      return { status: 'ok', count: args.action === 'quickMove' ? 6 : args.count, effects: 'confirmed' };
    },
  };
  const plankSmeltRes = await PLAYBOOK_MODULES.produce.run(
    { method: 'smelt', item: 'iron_ingot', count: 6, fuelItem: 'oak_planks', pollMs: 1 },
    { mc: plankFuelMc, helpers: createHelpers(plankFuelMc), budget: { nearLimit: () => false, remainingWallMs: () => 300_000 } }
  );
  assert.equal(plankSmeltRes.status, 'ok');
  const fuelMove = plankFuelMoves.find((m) => m.action === 'move' && m.to === 1);
  assert.equal(fuelMove.count, 4);

  // 4. Long-smelt adaptive polling exceeds old 30-poll cap when wall budget permits
  let longPolls = 0;
  const longSmeltMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: {} };
      if (what === 'blocks') return { blocks: [{ pos: { x: 1, y: 63, z: 0 }, state: 'known', block: 'stone' }] };
      longPolls++;
      return {
        id: 9,
        isPlayerInventory: false,
        inventoryStart: 3,
        windowGeneration: 1,
        properties: { 0: 400 },
        containerSlots: [
          { slot: 0, name: 'raw_iron', count: 32 },
          { slot: 1, name: 'coal', count: 4 },
          ...(longPolls >= 36 ? [{ slot: 2, name: 'iron_ingot', count: 32 }] : []),
        ],
        playerSlots: [],
      };
    },
    find: async () => [{ block: 'blast_furnace', pos: { x: 1, y: 64, z: 0 }, distance: 1 }],
    use: async () => ({ status: 'ok', window: { id: 9, generation: 1 }, effects: 'confirmed' }),
    wait: async () => ({ status: 'ok', effects: 'confirmed' }),
    window: async (args) => ({ status: 'ok', count: args.action === 'quickMove' ? 32 : args.count, effects: 'confirmed' }),
  };
  const longRes = await PLAYBOOK_MODULES.produce.run(
    { method: 'smelt', item: 'iron_ingot', count: 32, pollMs: 2500 },
    { mc: longSmeltMc, helpers: createHelpers(longSmeltMc), budget: { nearLimit: () => false, remainingWallMs: () => 600_000 } }
  );
  assert.equal(longRes.status, 'ok');
  assert.equal(longRes.confirmed, 32);
  assert.ok(longPolls >= 36);
});

test('W3-2 transfer: non-stackable count=1, bare wantedAll vs strictCount, stash owned count, multi-chest ordering, confirmed throw', async () => {
  // 1. Multi-chest fetch ordered by mc.observe({ what: 'containers' }) + bare string wantedAll succeeds with >=1
  const openOrder = [];
  let activeChest = null;
  const multiFetchMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: {}, emptySlots: 36 };
      if (what === 'containers') {
        return {
          containers: [
            { pos: { x: 1, y: 64, z: 0 }, containerType: 'chest', stale: false, items: [{ slot: 0, name: 'dirt', count: 64 }] },
            { pos: { x: 3, y: 64, z: 0 }, containerType: 'chest', stale: false, items: [{ slot: 0, name: 'iron_pickaxe', count: 1 }, { slot: 1, name: 'coal', count: 12 }] },
          ],
        };
      }
      const slots = activeChest === '3,64,0'
        ? [{ slot: 0, name: 'iron_pickaxe', count: 1, maxStackSize: 1 }, { slot: 1, name: 'coal', count: 12, maxStackSize: 64 }]
        : [{ slot: 0, name: 'dirt', count: 64, maxStackSize: 64 }];
      return { id: 5, isPlayerInventory: false, inventoryStart: 27, windowGeneration: 1, containerSlots: slots, playerSlots: [] };
    },
    find: async () => [
      { block: 'chest', pos: { x: 1, y: 64, z: 0 }, distance: 1 },
      { block: 'chest', pos: { x: 3, y: 64, z: 0 }, distance: 3 },
    ],
    use: async (args) => {
      activeChest = `${args.aim.pos.x},${args.aim.pos.y},${args.aim.pos.z}`;
      openOrder.push(activeChest);
      return { status: 'ok', window: { id: 5, generation: 1 }, effects: 'confirmed' };
    },
    window: async (args) => ({ status: 'ok', count: args.action === 'quickMove' ? (args.slot === 0 ? 1 : 12) : args.count, effects: 'confirmed' }),
  };

  const bareFetchRes = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'fetch', items: ['iron_pickaxe', 'coal'] },
    { mc: multiFetchMc, helpers: createHelpers(multiFetchMc), budget: { nearLimit: () => false } }
  );
  assert.equal(bareFetchRes.status, 'ok');
  assert.equal(bareFetchRes.confirmed, 13);
  assert.equal(openOrder[0], '3,64,0', 'Must prioritize remembered chest containing targets');

  // Same bare fetch with strictCount:true escalates when coal < 64
  const strictFetchRes = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'fetch', items: ['coal'], strictCount: true },
    { mc: multiFetchMc, helpers: createHelpers(multiFetchMc), budget: { nearLimit: () => false } }
  );
  assert.equal(strictFetchRes.status, 'escalate');
  assert.equal(strictFetchRes.confirmed, 12);
  assert.equal(strictFetchRes.remaining, 52);

  // 2. Stash bare string stashes owned count (10, not 64!) and spills across multiple chests
  const stashMoves = [];
  let stashChest = null;
  const multiStashMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: { coal: 10 }, emptySlots: 35 };
      if (what === 'containers') return { containers: [] };
      const cSlots = stashChest === '1,64,0'
        ? Array.from({ length: 27 }, (_, slot) => ({ slot, name: 'dirt', count: 64, maxStackSize: 64 })) // full chest!
        : [];
      return {
        id: 6,
        isPlayerInventory: false,
        inventoryStart: 27,
        windowGeneration: 1,
        containerSlots: cSlots,
        playerSlots: [{ slot: 9, name: 'coal', count: 10, maxStackSize: 64 }],
      };
    },
    find: async () => [
      { block: 'chest', pos: { x: 1, y: 64, z: 0 }, distance: 1 },
      { block: 'chest', pos: { x: 2, y: 64, z: 0 }, distance: 2 },
    ],
    use: async (args) => {
      stashChest = `${args.aim.pos.x},${args.aim.pos.y},${args.aim.pos.z}`;
      return { status: 'ok', window: { id: 6, generation: 1 }, effects: 'confirmed' };
    },
    window: async (args) => {
      if (args.action === 'quickMove') stashMoves.push({ chest: stashChest, count: 10 });
      return { status: 'ok', count: args.action === 'quickMove' ? 10 : args.count, effects: 'confirmed' };
    },
  };
  const stashBareRes = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'stash', items: ['coal'] },
    { mc: multiStashMc, helpers: createHelpers(multiStashMc), budget: { nearLimit: () => false } }
  );
  assert.equal(stashBareRes.status, 'ok');
  assert.equal(stashBareRes.confirmed, 10);
  assert.deepEqual(stashMoves, [{ chest: '2,64,0', count: 10 }]);

  // 3. A confirmed throw and even a missing drop do not identify the collector.
  let dropStillPresent = false;
  let ironInv = 4;
  const giveProbeMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: ironInv > 0 ? { iron_ingot: ironInv } : {}, emptySlots: 35 };
      return { id: 0, isPlayerInventory: true, playerSlots: ironInv > 0 ? [{ slot: 9, name: 'iron_ingot', count: ironInv }] : [] };
    },
    find: async ({ kind }) => {
      if (kind === 'entities') return [{ id: 12, username: 'Alex', distance: 2, pos: { x: 2, y: 64, z: 0 } }];
      if (kind === 'drops') return dropStillPresent ? [{ id: 901, item: 'iron_ingot' }] : [];
      return [];
    },
    drop: async (args) => {
      ironInv -= args.count;
      return { status: 'ok', item: args.item, count: args.count, entityId: 901, effects: 'confirmed' };
    },
    wait: async () => ({ status: 'ok', effects: 'confirmed' }),
  };
  const giveConfirmed = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'give', toPlayer: 'Alex', item: 'iron_ingot', count: 4 },
    { mc: giveProbeMc, helpers: createHelpers(giveProbeMc), budget: { nearLimit: () => false } }
  );
  assert.equal(giveConfirmed.status, 'ok');
  assert.equal(giveConfirmed.thrown, 4);
  assert.equal(giveConfirmed.confirmed, 4);
  assert.equal(giveConfirmed.delivered, 'unverified_pickup');
  assert.equal(giveConfirmed.recipientCollected, false);

  ironInv = 4;
  dropStillPresent = true;
  const giveUnverified = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'give', toPlayer: 'Alex', item: 'iron_ingot', count: 4 },
    { mc: giveProbeMc, helpers: createHelpers(giveProbeMc), budget: { nearLimit: () => false } }
  );
  assert.equal(giveUnverified.status, 'ok');
  assert.equal(giveUnverified.thrown, 4);
  assert.equal(giveUnverified.delivered, 'unverified_pickup');
  assert.equal(giveUnverified.recipientCollected, false);
});

test('W3-2 place, tend, survey: toward-retry, light/repair/ignite modes, tend interact_entity zero-success, survey coverage', async () => {
  // 1. A notSent out-of-reach placement recovers via a real placement face.
  const retryMoves = [];
  let placeTry = 0;
  const placeRetryMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: { cobblestone: 4 } };
      return { blocks: [{ pos: { x: 3, y: 64, z: 0 }, state: 'known', block: 'air', properties: {} }] };
    },
    equip: async () => ({ status: 'ok', equipped: true, effects: 'confirmed' }),
    move: async (args) => {
      validateCapabilityArgs('mc.move', args);
      retryMoves.push(args);
      return { status: 'ok', reached: true, pos: { x: 1, y: 64, z: 0 }, effects: 'confirmed' };
    },
    use: async () => {
      placeTry++;
      if (placeTry === 1) return { status: 'blocked', dispatch: 'notSent', reason: 'out_of_reach', effects: 'confirmed' };
      return { status: 'ok', confirmed: true, effects: 'confirmed' };
    },
  };
  const towardRes = await PLAYBOOK_MODULES.place.run(
    { block: 'cobblestone', cells: [{ pos: { x: 3, y: 64, z: 0 } }] },
    { mc: placeRetryMc, helpers: createHelpers(placeRetryMc), budget: { nearLimit: () => false } }
  );
  assert.equal(towardRes.status, 'ok');
  assert.deepEqual(retryMoves[0].work, { op: 'place', targets: [{ x: 3, y: 64, z: 0 }] });

  // 2. place mode: 'light' auto-scans floor cells >= 6m from existing torches
  const lightPlaced = [];
  const lightMc = {
    observe: async ({ what, min, max, positions }) => {
      if (what === 'state') return { pos: { x: 0.5, y: 64, z: 0.5 }, inventory: { torch: 8 } };
      if (what === 'box') {
        const sx = max.x - min.x + 1;
        const sy = max.y - min.y + 1;
        const sz = max.z - min.z + 1;
        const rle = [];
        for (let y = min.y; y <= max.y; y++) rle.push([y <= 63 ? 0 : 1, sx * sz]);
        return { min, max, size: { x: sx, y: sy, z: sz }, palette: ['stone', 'air'], rle, complete: true };
      }
      return { blocks: positions.map((pos) => ({ pos, state: 'known', block: 'air', properties: {} })) };
    },
    find: async () => [{ block: 'torch', pos: { x: 0, y: 64, z: 0 } }],
    move: async (args) => ({ status: 'ok', reached: true, pos: args.to ?? args.near, edits: { broken: 0, placed: 0 }, effects: 'confirmed' }),
    equip: async () => ({ status: 'ok', equipped: true, effects: 'confirmed' }),
    use: async (args) => {
      lightPlaced.push(args.aim.pos);
      return { status: 'ok', confirmed: true, effects: 'confirmed' };
    },
  };
  const lightRes = await PLAYBOOK_MODULES.place.run(
    { mode: 'light', radius: 8 },
    { mc: lightMc, helpers: createHelpers(lightMc), budget: { nearLimit: () => false } }
  );
  assert.equal(lightRes.status, 'ok');
  assert.ok(lightRes.confirmed >= 1);
  assert.ok(lightPlaced.every((p) => Math.hypot(p.x, p.z) >= 6));

  // 3. place mode: 'repair' handles already_satisfied & replaces mismatched blocks when replaceMismatched: true
  const repairDug = [];
  const repairMc = {
    observe: async ({ what, positions }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: { cobblestone: 4 } };
      return {
        blocks: positions.map((pos) => ({
          pos,
          state: 'known',
          block: pos.x === 1 ? 'cobblestone' : 'dirt',
          properties: {},
        })),
      };
    },
    dig: async (args) => { repairDug.push(args.pos); return { status: 'ok', broken: true, effects: 'confirmed' }; },
    equip: async () => ({ status: 'ok', equipped: true, effects: 'confirmed' }),
    use: async () => ({ status: 'ok', confirmed: true, effects: 'confirmed' }),
  };
  const repairSat = await PLAYBOOK_MODULES.place.run(
    { mode: 'repair', block: 'cobblestone', cells: [{ pos: { x: 1, y: 64, z: 0 } }] },
    { mc: repairMc, helpers: createHelpers(repairMc), budget: { nearLimit: () => false } }
  );
  assert.equal(repairSat.status, 'ok');
  assert.equal(repairSat.reason, 'already_satisfied');

  const repairReplace = await PLAYBOOK_MODULES.place.run(
    { mode: 'repair', block: 'cobblestone', replaceMismatched: true, cells: [{ pos: { x: 2, y: 64, z: 0 } }] },
    { mc: repairMc, helpers: createHelpers(repairMc), budget: { nearLimit: () => false } }
  );
  assert.equal(repairReplace.status, 'ok');
  assert.equal(repairDug.length, 1);

  // 4. place mode: 'ignite' without top-level block
  const igniteMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 }, inventory: { flint_and_steel: 1 } }),
    equip: async () => ({ status: 'ok', equipped: true, effects: 'confirmed' }),
    use: async () => ({ status: 'ok', confirmed: true, effects: 'confirmed', portal: true }),
  };
  const ignRes = await PLAYBOOK_MODULES.place.run(
    { mode: 'ignite', ignitePos: { x: 2, y: 64, z: 0 } },
    { mc: igniteMc, helpers: createHelpers(igniteMc), budget: { nearLimit: () => false } }
  );
  assert.equal(ignRes.status, 'ok');
  assert.equal(ignRes.checkpoint.portalIgnited, true);

  // 5. tend interact_entity escalates when 0 interactions succeed while remaining > 0
  const tendEntFailMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 }, inventory: { wheat: 4 } }),
    find: async () => [{ id: 50, name: 'cow', pos: { x: 2, y: 64, z: 0 } }],
    equip: async () => ({ status: 'ok', equipped: true, effects: 'confirmed' }),
    use: async () => ({ status: 'blocked', reason: 'out_of_reach', effects: 'confirmed' }),
  };
  const tendEntFail = await PLAYBOOK_MODULES.tend.run(
    { action: 'interact_entity', entityName: 'cow', item: 'wheat' },
    { mc: tendEntFailMc, helpers: createHelpers(tendEntFailMc), budget: { nearLimit: () => false } }
  );
  assert.equal(tendEntFail.status, 'escalate');
  assert.equal(tendEntFail.confirmed, 0);
  assert.equal(tendEntFail.remaining, 1);

  // 6. survey supports default radius: 32, includes coverage when present, and stays silent
  const surveyFindArgs = [];
  let surveyEmits = 0;
  const surveyCovMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 }, health: 20, food: 20 }),
    find: async (args) => {
      surveyFindArgs.push(args);
      const arr = [{ block: 'iron_ore', pos: { x: 5, y: 64, z: 0 }, count: 3, distance: 5 }];
      Object.defineProperty(arr, 'coverage', {
        value: { sectionsTotal: 10, sectionsLoaded: 8, sectionsUnloaded: 2, ratio: 0.8 },
        enumerable: false,
      });
      return arr;
    },
  };
  const surveyCovRes = await PLAYBOOK_MODULES.survey.run(
    { targets: ['iron_ore'], avoidHazards: false },
    { mc: surveyCovMc, helpers: createHelpers(surveyCovMc), emit: async () => { surveyEmits++; } }
  );
  assert.equal(surveyCovRes.status, 'ok');
  assert.equal(surveyFindArgs[0].radius, 32);
  assert.deepEqual(surveyCovRes.coverage, { sectionsTotal: 10, sectionsLoaded: 8, sectionsUnloaded: 2, ratio: 0.8 });
  assert.equal(surveyEmits, 0);
});

test('R1F-5 P1-4 & P1-3: craftBudget never authorizes diamond craft, non-craft chest borrow runs before craft gates, and maxCrafts=0 skips crafting cleanly', async () => {
  // 1. allowDiamondCraft:false + craftBudget:['diamond','stick'] with NO chest tool -> refuses craft with diamond_craft_requires_approval.
  const craftCalls = [];
  const noBorrowMc = {
    observe: async ({ what }) => {
      if (what === 'state') {
        return { pos: { x: 0.5, y: 64, z: 0.5 }, health: 20, food: 20, inventory: { diamond: 5, stick: 4 }, equipment: {}, emptySlots: 30 };
      }
      if (what === 'containers') return { containers: [] };
      return { blocks: [] };
    },
    find: async ({ kind }) => {
      if (kind === 'recipes') {
        return { recipes: [{ item: 'diamond_pickaxe', requiresTable: true, ingredients: { diamond: 3, stick: 2 } }] };
      }
      return [];
    },
    window: async (args) => { craftCalls.push(args); return { status: 'ok', crafted: 1, effects: 'confirmed' }; },
    equip: async () => ({ status: 'ok', equipped: true, effects: 'confirmed' }),
    use: async () => ({ status: 'ok', effects: 'confirmed' }),
    move: async () => ({ status: 'ok', reached: true, pos: { x: 0.5, y: 64, z: 0.5 }, effects: 'confirmed' }),
  };
  const refusedRes = await PLAYBOOK_MODULES.sustain.run(
    { needs: ['tool'], toolItem: 'diamond_pickaxe', allowDiamondCraft: false, craftBudget: ['diamond', 'stick'] },
    { mc: noBorrowMc, helpers: createHelpers(noBorrowMc), budget: { nearLimit: () => false } }
  );
  assert.equal(refusedRes.status, 'escalate');
  assert.equal(refusedRes.reason, 'diamond_craft_requires_approval');
  assert.equal(craftCalls.length, 0);

  // 2. Same params WITH an already-crafted diamond_pickaxe in a chest -> borrows from chest & equips, 0 craft calls!
  const inv2 = { diamond: 5, stick: 4 };
  const eq2 = { hand: null };
  const borrowCraftCalls = [];
  const borrowMc = {
    observe: async ({ what }) => {
      if (what === 'state') {
        return { pos: { x: 0.5, y: 64, z: 0.5 }, health: 20, food: 20, inventory: { ...inv2 }, equipment: { ...eq2 }, emptySlots: 30 };
      }
      if (what === 'containers') {
        return {
          containers: [{
            pos: { x: 2, y: 64, z: 0 },
            containerType: 'chest',
            stale: false,
            updatedAt: Date.now(),
            items: [{ slot: 0, name: 'diamond_pickaxe', count: 1 }],
          }],
        };
      }
      if (what === 'window') {
        return {
          id: 4,
          type: 'generic_9x3',
          isPlayerInventory: false,
          inventoryStart: 27,
          windowGeneration: 1,
          containerSlots: [{ slot: 0, name: 'diamond_pickaxe', count: 1 }],
          playerSlots: [],
        };
      }
      return { blocks: [] };
    },
    find: async () => [],
    use: async () => ({ status: 'ok', window: { id: 4, generation: 1 }, effects: 'confirmed' }),
    window: async (args) => {
      if (args.action === 'craft') borrowCraftCalls.push(args);
      if (args.action === 'quickMove' && args.slot === 0) {
        inv2.diamond_pickaxe = 1;
        return { status: 'ok', count: 1, effects: 'confirmed' };
      }
      return { status: 'ok', effects: 'confirmed' };
    },
    equip: async ({ item }) => { eq2.hand = item; return { status: 'ok', equipped: true, effects: 'confirmed' }; },
    move: async () => ({ status: 'ok', reached: true, pos: { x: 1.5, y: 64, z: 0.5 }, effects: 'confirmed' }),
  };
  const borrowedRes = await PLAYBOOK_MODULES.sustain.run(
    { needs: ['tool'], toolItem: 'diamond_pickaxe', allowDiamondCraft: false, craftBudget: ['diamond', 'stick'], maxCrafts: 0 },
    { mc: borrowMc, helpers: createHelpers(borrowMc), budget: { nearLimit: () => false } }
  );
  assert.equal(borrowedRes.status, 'ok', JSON.stringify(borrowedRes));
  assert.equal(eq2.hand, 'diamond_pickaxe');
  assert.equal(borrowCraftCalls.length, 0);

  // 3. maxCrafts: 0 with no chest tool -> skips Stage 4 cleanly with craft_disabled (0 recipe/craft calls).
  let maxCrafts0Recipes = 0;
  const maxCrafts0Mc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0.5, y: 64, z: 0.5 }, health: 20, food: 20, inventory: { iron_ingot: 3, stick: 2 }, equipment: {}, emptySlots: 30 };
      if (what === 'containers') return { containers: [] };
      return { blocks: [] };
    },
    find: async ({ kind }) => { if (kind === 'recipes') maxCrafts0Recipes++; return []; },
    use: async () => ({ status: 'ok', effects: 'confirmed' }),
    window: async () => ({ status: 'ok', effects: 'confirmed' }),
  };
  const zeroCraftRes = await PLAYBOOK_MODULES.sustain.run(
    { needs: ['tool'], toolItem: 'iron_pickaxe', maxCrafts: 0, allowChestSearch: false },
    { mc: maxCrafts0Mc, helpers: createHelpers(maxCrafts0Mc), budget: { nearLimit: () => false } }
  );
  assert.equal(zeroCraftRes.status, 'escalate');
  assert.equal(zeroCraftRes.reason, 'craft_disabled');
  assert.equal(maxCrafts0Recipes, 0);
});

test('R1F-5 P1-8: moveSegmented never calls blind mc.control(forward) and only retries retryable notSent reasons', async () => {
  const controlCalls = [];
  const lookCalls = [];
  const retryMoves = [];
  const retryableMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 } }),
    look: async (args) => { lookCalls.push(args); return { status: 'ok', effects: 'confirmed' }; },
    control: async (args) => { controlCalls.push(args); return { status: 'ok', effects: 'confirmed' }; },
    move: async (args) => {
      validateCapabilityArgs('mc.move', args);
      retryMoves.push(args);
      if (retryMoves.length === 1) {
        return { status: 'blocked', dispatch: 'notSent', reached: false, reason: 'out_of_reach', pos: { x: 0, y: 64, z: 0 }, effects: 'confirmed' };
      }
      return { status: 'ok', reached: true, pos: { x: 2.5, y: 64, z: 0 }, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
    },
  };
  const retryRes = await createHelpers(retryableMc).moveSegmented({ x: 3, y: 64, z: 0 }, { range: 1.5, route: 'safe' });
  assert.equal(retryRes.reached, true);
  assert.equal(retryMoves.length, 2);
  assert.ok(retryMoves[1].range > retryMoves[0].range && retryMoves[1].range <= 4.2);
  assert.equal(controlCalls.length, 0);
  assert.equal(lookCalls.length, 0);

  // Non-retryable policy/fence/leash/abort blocks MUST NOT retry and MUST NOT call mc.control.
  for (const nonRetryable of ['policy_denied', 'leash_exceeded', 'zone_denied', 'write_fence', 'aborted']) {
    let calls = 0;
    let ctrl = 0;
    const deniedMc = {
      observe: async () => ({ pos: { x: 0, y: 64, z: 0 } }),
      control: async () => { ctrl++; return { status: 'ok', effects: 'confirmed' }; },
      move: async () => {
        calls++;
        return { status: 'blocked', dispatch: 'notSent', reached: false, reason: nonRetryable, pos: { x: 0, y: 64, z: 0 }, effects: 'confirmed' };
      },
    };
    const res = await createHelpers(deniedMc).moveSegmented({ x: 3, y: 64, z: 0 }, { range: 1.5, route: 'safe' });
    assert.equal(res.reached, false);
    assert.equal(res.reason, nonRetryable);
    assert.equal(calls, 1, `Expected 0 retries for ${nonRetryable}, got ${calls - 1}`);
    assert.equal(ctrl, 0);
  }
});

test('R1F-5 P1-10 & S4: produce(smelt) rejects chests (known block & unknown window family) without taking dirt and extracts slot 2 atomically', async () => {
  // 1. Explicit furnacePos that is a known chest -> rejected immediately before mc.use.
  let chestUseCalls = 0;
  const knownChestMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: { raw_iron: 2, coal: 1 } };
      return { blocks: [{ pos: { x: 1, y: 64, z: 0 }, state: 'known', block: 'chest' }] };
    },
    use: async () => { chestUseCalls++; return { status: 'ok', effects: 'confirmed' }; },
  };
  const knownChestRes = await PLAYBOOK_MODULES.produce.run(
    { method: 'smelt', input: 'raw_iron', output: 'iron_ingot', count: 2, furnacePos: { x: 1, y: 64, z: 0 } },
    { mc: knownChestMc, helpers: createHelpers(knownChestMc), budget: { nearLimit: () => false } }
  );
  assert.equal(knownChestRes.status, 'escalate');
  assert.equal(knownChestRes.reason, 'invalid_station');
  assert.equal(chestUseCalls, 0);

  // 2. Unknown block at furnacePos opens a chest window with dirt in slot 2 -> rejected & closed immediately, 0 dirt taken!
  const chestWinCalls = [];
  const unknownChestMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: { raw_iron: 2, coal: 1 } };
      if (what === 'blocks') return { blocks: [{ pos: { x: 1, y: 64, z: 0 }, state: 'unknown', block: null }, { pos: { x: 1, y: 63, z: 0 }, state: 'known', block: 'stone' }] };
      return {
        id: 11,
        type: 'generic_9x3',
        isPlayerInventory: false,
        inventoryStart: 27,
        windowGeneration: 5,
        containerSlots: [{ slot: 2, name: 'dirt', count: 16 }],
        playerSlots: [{ slot: 9, name: 'raw_iron', count: 2 }],
      };
    },
    use: async () => ({ status: 'ok', window: { id: 11, generation: 5, type: 'generic_9x3' }, effects: 'confirmed' }),
    window: async (args) => { chestWinCalls.push(args); return { status: 'ok', effects: 'confirmed' }; },
  };
  const unknownChestRes = await PLAYBOOK_MODULES.produce.run(
    { method: 'smelt', input: 'raw_iron', count: 2, furnacePos: { x: 1, y: 64, z: 0 } },
    { mc: unknownChestMc, helpers: createHelpers(unknownChestMc), budget: { nearLimit: () => false } }
  );
  assert.equal(unknownChestRes.status, 'escalate');
  assert.equal(unknownChestRes.reason, 'invalid_station');
  assert.equal(unknownChestRes.confirmed, 0);
  assert.deepEqual(chestWinCalls, [{ action: 'close', windowId: 11, generation: 5 }]);

  // 3. Furnace output stack of 5 when count: 2 -> extracts slot 2 atomically via quickMove(2) (MC 1.20.1 craftingResultSlot cannot be split via partial move).
  const atomicCalls = [];
  let furnaceOutCount = 5;
  const atomicSmeltMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: {} };
      if (what === 'blocks') return { blocks: [{ pos: { x: 1, y: 64, z: 0 }, state: 'known', block: 'furnace' }, { pos: { x: 1, y: 63, z: 0 }, state: 'known', block: 'stone' }] };
      return {
        id: 12,
        type: 'furnace',
        isPlayerInventory: false,
        inventoryStart: 3,
        windowGeneration: 2,
        properties: { 0: 200 },
        containerSlots: furnaceOutCount > 0 ? [{ slot: 2, name: 'iron_ingot', count: furnaceOutCount }] : [],
        playerSlots: [],
      };
    },
    use: async () => ({ status: 'ok', window: { id: 12, generation: 2, type: 'furnace' }, effects: 'confirmed' }),
    wait: async () => ({ status: 'ok', effects: 'confirmed' }),
    window: async (args) => {
      validateCapabilityArgs('mc.window', args);
      atomicCalls.push(args);
      if (args.action === 'quickMove' && args.slot === 2) {
        const taken = furnaceOutCount;
        furnaceOutCount = 0;
        return {
          status: 'ok',
          changedSlots: [{ slot: 2, before: { name: 'iron_ingot', count: taken }, after: null, countDelta: -taken }],
          effects: 'confirmed',
        };
      }
      return { status: 'ok', effects: 'confirmed' };
    },
  };
  const atomicRes = await PLAYBOOK_MODULES.produce.run(
    { method: 'smelt', input: 'raw_iron', count: 2, furnacePos: { x: 1, y: 64, z: 0 }, pollMs: 1 },
    { mc: atomicSmeltMc, helpers: createHelpers(atomicSmeltMc), budget: { nearLimit: () => false } }
  );
  assert.equal(atomicRes.status, 'ok');
  assert.equal(atomicRes.confirmed, 5);
  assert.equal(atomicRes.remaining, 0);
  assert.equal(furnaceOutCount, 0);
  assert.equal(atomicCalls.some((c) => c.action === 'move' && c.from === 2), false);
  assert.deepEqual(atomicCalls, [
    { action: 'quickMove', slot: 2, windowId: 12, generation: 2 },
    { action: 'close', windowId: 12, generation: 2 },
  ]);
});

test('R1F-5 F2 & F3: exact partnerPos keeps adjacent chest-bank chests openable, transfer excludes workstations, and blind peeks/radius/TTL stay bounded', async () => {
  // 1. Chest bank: 54-slot double chest at (3,64,0)+(4,64,0), independent chest right next to it at (3,64,1) holding iron_sword.
  const bankInv = {};
  const bankOpened = [];
  let activeBankKey = null;
  const bankMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 2, y: 64, z: 0 }, health: 20, food: 20, inventory: { ...bankInv }, equipment: {}, emptySlots: 30 };
      if (what === 'containers') {
        return {
          containers: [{
            pos: { x: 3, y: 64, z: 0 },
            partnerPos: { x: 4, y: 64, z: 0 },
            containerType: 'chest',
            stale: true,
            items: [],
          }],
        };
      }
      return {
        id: 21,
        type: activeBankKey === '3,64,0' ? 'generic_9x6' : 'generic_9x3',
        isPlayerInventory: false,
        inventoryStart: activeBankKey === '3,64,0' ? 54 : 27,
        ...(activeBankKey === '3,64,0' ? { partnerPos: { x: 4, y: 64, z: 0 } } : {}),
        windowGeneration: 1,
        containerSlots: activeBankKey === '3,64,1' ? [{ slot: 0, name: 'iron_sword', count: 1 }] : [],
        playerSlots: [],
      };
    },
    find: async ({ kind }) => {
      if (kind === 'blocks') {
        return [
          { block: 'chest', pos: { x: 3, y: 64, z: 0 }, distance: 1 },
          { block: 'chest', pos: { x: 4, y: 64, z: 0 }, distance: 2 }, // exact partner - MUST skip
          { block: 'chest', pos: { x: 3, y: 64, z: 1 }, distance: 1.4 }, // independent adjacent chest - MUST NOT skip!
        ];
      }
      return [];
    },
    use: async (args) => {
      activeBankKey = `${args.aim.pos.x},${args.aim.pos.y},${args.aim.pos.z}`;
      bankOpened.push(activeBankKey);
      return {
        status: 'ok',
        window: {
          id: 21,
          generation: 1,
          ...(activeBankKey === '3,64,0' ? { partnerPos: { x: 4, y: 64, z: 0 } } : {}),
        },
        effects: 'confirmed',
      };
    },
    window: async (args) => {
      if (args.action === 'quickMove' && activeBankKey === '3,64,1') {
        bankInv.iron_sword = 1;
        return { status: 'ok', count: 1, effects: 'confirmed' };
      }
      return { status: 'ok', effects: 'confirmed' };
    },
    move: async () => ({ status: 'ok', reached: true, pos: { x: 2, y: 64, z: 0 }, effects: 'confirmed' }),
  };
  const bankAcq = await createHelpers(bankMc).acquireItemOrGear(bankMc, null, { kind: 'weapon', minRank: 1 }, { allowCraft: false });
  assert.equal(bankAcq.ok, true);
  assert.equal(bankAcq.item, 'iron_sword');
  assert.equal(bankOpened.includes('3,64,0'), true);
  assert.equal(bankOpened.includes('4,64,0'), false);
  assert.equal(bankOpened.includes('3,64,1'), true);

  // 2. Transfer automatic stash excludes remembered furnace/smoker/blast_furnace/crafting_table and uses only storage containers.
  const stashOpened = [];
  const filterMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: { cobblestone: 16 }, emptySlots: 30 };
      if (what === 'containers') {
        return {
          containers: [
            { pos: { x: 1, y: 64, z: 0 }, containerType: 'furnace', stale: false, items: [] },
            { pos: { x: 1, y: 64, z: 1 }, containerType: 'blast_furnace', stale: false, items: [] },
            { pos: { x: 1, y: 64, z: -1 }, containerType: 'smoker', stale: false, items: [] },
            { pos: { x: 2, y: 64, z: 0 }, containerType: 'crafting_table', stale: false, items: [] },
            { pos: { x: 3, y: 64, z: 0 }, containerType: 'barrel', stale: false, slotCount: 27, items: [] },
          ],
        };
      }
      return {
        id: 30,
        type: 'generic_9x3',
        isPlayerInventory: false,
        inventoryStart: 27,
        windowGeneration: 1,
        containerSlots: [],
        playerSlots: [{ slot: 9, name: 'cobblestone', count: 16 }],
      };
    },
    find: async () => [],
    use: async (args) => {
      stashOpened.push(`${args.aim.pos.x},${args.aim.pos.y},${args.aim.pos.z}`);
      return { status: 'ok', window: { id: 30, generation: 1 }, effects: 'confirmed' };
    },
    window: async (args) => ({ status: 'ok', count: args.action === 'quickMove' ? 16 : args.count, effects: 'confirmed' }),
  };
  const filteredStash = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'stash', item: 'cobblestone', count: 16 },
    { mc: filterMc, helpers: createHelpers(filterMc), budget: { nearLimit: () => false } }
  );
  assert.equal(filteredStash.status, 'ok');
  assert.deepEqual(stashOpened, ['3,64,0']);

  // 3. Blind chest peeks capped at 3, search radius capped at 20m, and expired negative cache (> 30s) re-peeked!
  const capFindRadii = [];
  const capOpened = [];
  const capMc = {
    observe: async ({ what, radius }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: {}, equipment: {}, emptySlots: 36 };
      if (what === 'containers') {
        capFindRadii.push(radius);
        return {
          containers: [
            { pos: { x: 1, y: 64, z: 0 }, containerType: 'chest', stale: false, updatedAt: Date.now() - 1000, items: [] }, // fresh negative -> skip
            { pos: { x: 2, y: 64, z: 0 }, containerType: 'chest', stale: false, updatedAt: Date.now() - 60_000, items: [] }, // expired negative -> re-peek!
          ],
        };
      }
      return { id: 40, type: 'generic_9x3', isPlayerInventory: false, inventoryStart: 27, windowGeneration: 1, containerSlots: [], playerSlots: [] };
    },
    find: async ({ kind, radius }) => {
      if (kind === 'blocks') {
        capFindRadii.push(radius);
        return [
          { block: 'chest', pos: { x: 1, y: 64, z: 0 }, distance: 1 },
          { block: 'chest', pos: { x: 2, y: 64, z: 0 }, distance: 2 },
          { block: 'chest', pos: { x: 3, y: 64, z: 0 }, distance: 3 },
          { block: 'chest', pos: { x: 4, y: 64, z: 0 }, distance: 4 },
          { block: 'chest', pos: { x: 5, y: 64, z: 0 }, distance: 5 },
        ];
      }
      return [];
    },
    use: async (args) => {
      capOpened.push(`${args.aim.pos.x},${args.aim.pos.y},${args.aim.pos.z}`);
      return { status: 'ok', window: { id: 40, generation: 1 }, effects: 'confirmed' };
    },
    window: async () => ({ status: 'ok', effects: 'confirmed' }),
    move: async () => ({ status: 'ok', reached: true, pos: { x: 1, y: 64, z: 0 }, effects: 'confirmed' }),
  };
  await createHelpers(capMc).acquireItemOrGear(
    capMc,
    null,
    { item: 'diamond_pickaxe', exact: true },
    { allowCraft: false, maxChestPeeks: 10, chestSearchRadius: 50 }
  );
  assert.ok(capFindRadii.every((r) => r <= 20), `Expected all chest search radii <= 20, got ${JSON.stringify(capFindRadii)}`);
  assert.equal(capOpened.length, 3, `Expected blind peeks capped at 3, got ${capOpened.length}`);
  assert.equal(capOpened.includes('1,64,0'), false, 'Fresh negative cache should be skipped');
  assert.equal(capOpened.includes('2,64,0'), true, 'Expired negative cache (>30s) should be re-peeked');
});

test('R1F-5 F4: gather restores blocksBrokenUsed from bookState and enforces cumulative limit against original maxBreakBudget', async () => {
  let dugCount = 0;
  let coalInv = 0;
  const vein = [1, 2, 3].map((x) => ({ x, y: 64, z: 0 }));
  const f4Mc = {
    observe: async ({ what, positions }) => {
      if (what === 'state') {
        return { pos: { x: 0.5, y: 64, z: 0.5 }, food: 20, inventory: { iron_pickaxe: 1, coal: coalInv }, emptySlots: 30 };
      }
      if (what === 'window') return { playerSlots: [{ slot: 36, name: 'iron_pickaxe' }] };
      assert.equal(what, 'blocks');
      return knownBlocks(positions, (p) => vein.some((v) => coordKey(v) === coordKey(p)) ? 'coal_ore' : 'air');
    },
    find: async ({ kind }) => {
      if (kind === 'blocks') {
        return vein.map((pos) => ({ pos, block: 'coal_ore' }));
      }
      return [];
    },
    dig: async () => {
      dugCount++;
      coalInv++;
      return { status: 'ok', broken: true, effects: 'confirmed' };
    },
    move: async ({ work }) => workReached(work, { x: 0.5, y: 64, z: 0.5 }),
    wait: async () => ({ status: 'ok', effects: 'confirmed' }),
  };

  // Resuming with blocksBrokenUsed=3 and original maxBreakBudget=5 must allow exactly 2 more digs (total 5).
  const res = await PLAYBOOK_MODULES.gather.run(
    { item: 'coal', net_gain: 4, maxBreakBudget: 5, radius: 16 },
    {
      mc: f4Mc,
      helpers: createHelpers(f4Mc),
      budget: { nearLimit: () => false },
      runtimeCtx: { checkpoint: { bookState: { blocksBrokenUsed: 3 } } },
    }
  );
  assert.equal(res.status, 'escalate');
  assert.equal(res.reason, 'break_budget_exhausted');
  assert.equal(dugCount, 2);
  assert.equal(res.bookState.blocksBrokenUsed, 5);
});

test('R2-1, R2-3, R2-4: atomic furnace quickMove(2), complete MC 1.20.1 smelting output identity, and unconfirmed window close handling', async () => {
  // 1. R2-3 catalog verification: full vanilla 1.20.1 SMELT_OUTPUT_FOR_INPUT, expectedSmeltOutputFor, KNOWN_SMELT_OUTPUTS
  assert.equal(SMELT_OUTPUT_FOR_INPUT.stone_bricks, 'cracked_stone_bricks');
  assert.equal(SMELT_OUTPUT_FOR_INPUT.nether_bricks, 'cracked_nether_bricks');
  assert.equal(SMELT_OUTPUT_FOR_INPUT.deepslate_bricks, 'cracked_deepslate_bricks');
  assert.equal(SMELT_OUTPUT_FOR_INPUT.deepslate_tiles, 'cracked_deepslate_tiles');
  assert.equal(SMELT_OUTPUT_FOR_INPUT.polished_blackstone_bricks, 'cracked_polished_blackstone_bricks');
  assert.equal(SMELT_OUTPUT_FOR_INPUT.sandstone, 'smooth_sandstone');
  assert.equal(SMELT_OUTPUT_FOR_INPUT.red_sandstone, 'smooth_red_sandstone');
  assert.equal(SMELT_OUTPUT_FOR_INPUT.quartz_block, 'smooth_quartz');
  assert.equal(SMELT_OUTPUT_FOR_INPUT.basalt, 'smooth_basalt');
  assert.equal(SMELT_OUTPUT_FOR_INPUT.red_terracotta, 'red_glazed_terracotta');
  assert.equal(SMELT_OUTPUT_FOR_INPUT.light_blue_terracotta, 'light_blue_glazed_terracotta');
  assert.equal(expectedSmeltOutputFor('minecraft:stone_bricks'), 'cracked_stone_bricks');
  assert.equal(expectedSmeltOutputFor('oak_log'), 'charcoal');
  assert.equal(expectedSmeltOutputFor('stripped_cherry_wood'), 'charcoal');
  assert.equal(expectedSmeltOutputFor('custom_unmapped_input'), null);
  assert.equal(KNOWN_SMELT_OUTPUTS.has('iron_ingot'), true);
  assert.equal(KNOWN_SMELT_OUTPUTS.has('cooked_beef'), true);
  assert.equal(KNOWN_SMELT_OUTPUTS.has('cracked_stone_bricks'), true);
  assert.equal(KNOWN_SMELT_OUTPUTS.has('cyan_glazed_terracotta'), true);

  // Verify compiled ShadowRealm preload exposes SMELT_OUTPUT_FOR_INPUT, KNOWN_SMELT_OUTPUTS, expectedSmeltOutputFor on globalThis.__ITEM_CATALOG.
  const preloadRt = loadPlaybookRuntime({ overrideDir: null, playbook: 'produce' });
  const sandbox = {};
  runInNewContext(preloadRt.preloadCode, sandbox);
  assert.equal(sandbox.__ITEM_CATALOG.SMELT_OUTPUT_FOR_INPUT.stone_bricks, 'cracked_stone_bricks');
  assert.equal(sandbox.__ITEM_CATALOG.expectedSmeltOutputFor('stone_bricks'), 'cracked_stone_bricks');
  assert.equal(sandbox.__ITEM_CATALOG.KNOWN_SMELT_OUTPUTS.has('iron_ingot'), true);

  // 2. R2-1: produce(smelt) uses quickMove(2) atomically when outSlot.count > remaining and stops pulling once confirmed >= targetCount.
  let r21Polls = 0;
  const r21Calls = [];
  const r21Mc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: {} };
      if (what === 'blocks') return { blocks: [{ pos: { x: 1, y: 64, z: 0 }, state: 'known', block: 'furnace' }, { pos: { x: 1, y: 63, z: 0 }, state: 'known', block: 'stone' }] };
      r21Polls++;
      return {
        id: 21,
        type: 'furnace',
        isPlayerInventory: false,
        inventoryStart: 3,
        windowGeneration: 4,
        properties: { 0: 200 },
        containerSlots: [{ slot: 0, name: 'raw_iron', count: 10 }, { slot: 2, name: 'iron_ingot', count: 7 }],
        playerSlots: [],
      };
    },
    use: async () => ({ status: 'ok', window: { id: 21, generation: 4, type: 'furnace' }, effects: 'confirmed' }),
    wait: async () => ({ status: 'ok', effects: 'confirmed' }),
    window: async (args) => {
      validateCapabilityArgs('mc.window', args);
      r21Calls.push(args);
      if (args.action === 'quickMove' && args.slot === 2) {
        return { status: 'ok', count: 7, effects: 'confirmed' };
      }
      return { status: 'ok', effects: 'confirmed' };
    },
  };
  const r21Res = await PLAYBOOK_MODULES.produce.run(
    { method: 'smelt', input: 'raw_iron', count: 3, furnacePos: { x: 1, y: 64, z: 0 }, pollMs: 1 },
    { mc: r21Mc, helpers: createHelpers(r21Mc), budget: { nearLimit: () => false } }
  );
  assert.equal(r21Res.status, 'ok');
  assert.equal(r21Res.confirmed, 7);
  assert.equal(r21Res.remaining, 0);
  assert.equal(r21Polls, 2); // initial observe + 1 poll observe, then stops pulling once confirmed >= targetCount
  assert.equal(r21Calls.some((c) => c.action === 'move' && c.from === 2), false);
  assert.deepEqual(r21Calls, [
    { action: 'quickMove', slot: 2, windowId: 21, generation: 4 },
    { action: 'close', windowId: 21, generation: 4 },
  ]);

  // 3. R2-3: produce(smelt) with input:'stone_bricks' refuses leftover iron_ingot in slot 2 and accepts cracked_stone_bricks.
  let brickPoll = 0;
  const brickCalls = [];
  const brickMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: { stone_bricks: 2, coal: 1 } };
      if (what === 'blocks') return { blocks: [{ pos: { x: 1, y: 64, z: 0 }, state: 'known', block: 'furnace' }, { pos: { x: 1, y: 63, z: 0 }, state: 'known', block: 'stone' }] };
      brickPoll++;
      // Initial observe + poll 1 have unrelated leftover iron_ingot in slot 2; poll 2 has cracked_stone_bricks!
      const outItem = brickPoll <= 2
        ? { slot: 2, name: 'iron_ingot', count: 4 }
        : { slot: 2, name: 'cracked_stone_bricks', count: 2 };
      return {
        id: 22,
        type: 'furnace',
        isPlayerInventory: false,
        inventoryStart: 3,
        windowGeneration: 1,
        properties: { 0: 200 },
        containerSlots: [{ slot: 0, name: 'stone_bricks', count: 2 }, { slot: 1, name: 'coal', count: 1 }, outItem],
        playerSlots: [{ slot: 9, name: 'stone_bricks', count: 2 }],
      };
    },
    use: async () => ({ status: 'ok', window: { id: 22, generation: 1, type: 'furnace' }, effects: 'confirmed' }),
    wait: async () => ({ status: 'ok', effects: 'confirmed' }),
    window: async (args) => {
      validateCapabilityArgs('mc.window', args);
      brickCalls.push({ poll: brickPoll, ...args });
      if (args.action === 'quickMove' && args.slot === 2) {
        return { status: 'ok', count: 2, effects: 'confirmed' };
      }
      return { status: 'ok', effects: 'confirmed' };
    },
  };
  const brickRes = await PLAYBOOK_MODULES.produce.run(
    { method: 'smelt', input: 'stone_bricks', count: 2, furnacePos: { x: 1, y: 64, z: 0 }, pollMs: 1, maxPolls: 4 },
    { mc: brickMc, helpers: createHelpers(brickMc), budget: { nearLimit: () => false } }
  );
  assert.equal(brickRes.status, 'ok');
  assert.equal(brickRes.confirmed, 2);
  const quickMoves = brickCalls.filter((c) => c.action === 'quickMove');
  assert.equal(quickMoves.length, 1);
  assert.equal(quickMoves[0].poll, 3, 'Must ignore iron_ingot on poll 1 (observe #2) and only extract cracked_stone_bricks on poll 2 (observe #3)');

  // Unmapped input MUST STILL reject KNOWN_SMELT_OUTPUTS (e.g. iron_ingot, cooked_beef) in slot 2!
  const unmappedCalls = [];
  const unmappedMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: {} };
      if (what === 'blocks') return { blocks: [{ pos: { x: 1, y: 64, z: 0 }, state: 'known', block: 'furnace' }, { pos: { x: 1, y: 63, z: 0 }, state: 'known', block: 'stone' }] };
      return {
        id: 23,
        type: 'furnace',
        isPlayerInventory: false,
        inventoryStart: 3,
        windowGeneration: 1,
        properties: { 0: 200 },
        containerSlots: [
          { slot: 0, name: 'mystery_mineral', count: 2 },
          { slot: 1, name: 'coal', count: 1 },
          { slot: 2, name: 'cooked_beef', count: 4 },
        ],
        playerSlots: [],
      };
    },
    use: async () => ({ status: 'ok', window: { id: 23, generation: 1, type: 'furnace' }, effects: 'confirmed' }),
    wait: async () => ({ status: 'ok', effects: 'confirmed' }),
    window: async (args) => {
      unmappedCalls.push(args);
      return { status: 'ok', count: 4, effects: 'confirmed' };
    },
  };
  const unmappedRes = await PLAYBOOK_MODULES.produce.run(
    { method: 'smelt', input: 'mystery_mineral', count: 2, furnacePos: { x: 1, y: 64, z: 0 }, pollMs: 1, maxPolls: 2 },
    { mc: unmappedMc, helpers: createHelpers(unmappedMc), budget: { nearLimit: () => false } }
  );
  assert.equal(unmappedRes.status, 'escalate');
  assert.equal(unmappedRes.confirmed, 0);
  assert.equal(unmappedCalls.some((c) => c.action === 'quickMove'), false);

  // 4. R2-4 (produce): unconfirmed close (effects:'unknown') MUST NOT return status:'ok'; returns escalate + effects:'unknown' with truthful confirmed count.
  const closeUnconfProduceMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: {} };
      if (what === 'blocks') return { blocks: [{ pos: { x: 1, y: 64, z: 0 }, state: 'known', block: 'furnace' }, { pos: { x: 1, y: 63, z: 0 }, state: 'known', block: 'stone' }] };
      return {
        id: 24,
        type: 'furnace',
        isPlayerInventory: false,
        inventoryStart: 3,
        windowGeneration: 2,
        properties: { 0: 200 },
        containerSlots: [{ slot: 2, name: 'iron_ingot', count: 4 }],
        playerSlots: [],
      };
    },
    use: async () => ({ status: 'ok', window: { id: 24, generation: 2, type: 'furnace' }, effects: 'confirmed' }),
    wait: async () => ({ status: 'ok', effects: 'confirmed' }),
    window: async (args) => {
      if (args.action === 'quickMove') return { status: 'ok', count: 4, effects: 'confirmed' };
      if (args.action === 'close') return { status: 'unconfirmed', reason: 'close_ack_timeout', effects: 'unknown' };
      return { status: 'ok', effects: 'confirmed' };
    },
  };
  const closeUnconfProduceRes = await PLAYBOOK_MODULES.produce.run(
    { method: 'smelt', input: 'raw_iron', count: 4, furnacePos: { x: 1, y: 64, z: 0 }, pollMs: 1 },
    { mc: closeUnconfProduceMc, helpers: createHelpers(closeUnconfProduceMc), budget: { nearLimit: () => false } }
  );
  assert.notEqual(closeUnconfProduceRes.status, 'ok');
  assert.equal(closeUnconfProduceRes.status, 'escalate');
  assert.equal(closeUnconfProduceRes.reason, 'close_ack_timeout');
  assert.equal(closeUnconfProduceRes.effects, 'unknown');
  assert.equal(closeUnconfProduceRes.confirmed, 4);
  assert.equal(closeUnconfProduceRes.remaining, 0);

  // 5. R2-4 (transfer): fetch across 2 chests stops immediately after chest #1 unconfirmed close and NEVER opens chest #2!
  const fetchOpenedChests = [];
  let activeFetchChest = null;
  const closeUnconfFetchMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: {}, emptySlots: 36 };
      if (what === 'containers') return { containers: [] };
      const cSlots = activeFetchChest === '1,64,0'
        ? [{ slot: 0, name: 'iron_ingot', count: 3, maxStackSize: 64 }]
        : [{ slot: 0, name: 'iron_ingot', count: 10, maxStackSize: 64 }];
      return {
        id: 25,
        type: 'generic_9x3',
        isPlayerInventory: false,
        inventoryStart: 27,
        windowGeneration: 1,
        containerSlots: cSlots,
        playerSlots: [],
      };
    },
    find: async () => [
      { block: 'chest', pos: { x: 1, y: 64, z: 0 }, distance: 1 },
      { block: 'chest', pos: { x: 2, y: 64, z: 0 }, distance: 2 },
    ],
    use: async (args) => {
      activeFetchChest = `${args.aim.pos.x},${args.aim.pos.y},${args.aim.pos.z}`;
      fetchOpenedChests.push(activeFetchChest);
      return { status: 'ok', window: { id: 25, generation: 1, type: 'generic_9x3' }, effects: 'confirmed' };
    },
    window: async (args) => {
      if (args.action === 'quickMove') return { status: 'ok', count: 3, effects: 'confirmed' };
      if (args.action === 'close') return { status: 'unconfirmed', reason: 'close_timeout', effects: 'unknown' };
      return { status: 'ok', effects: 'confirmed' };
    },
  };
  const closeUnconfFetchRes = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'fetch', items: [{ item: 'iron_ingot', count: 8 }] },
    { mc: closeUnconfFetchMc, helpers: createHelpers(closeUnconfFetchMc), budget: { nearLimit: () => false } }
  );
  assert.equal(closeUnconfFetchRes.status, 'escalate');
  assert.equal(closeUnconfFetchRes.reason, 'close_timeout');
  assert.equal(closeUnconfFetchRes.effects, 'unknown');
  assert.equal(closeUnconfFetchRes.confirmed, 3);
  assert.equal(closeUnconfFetchRes.remaining, 5);
  assert.deepEqual(fetchOpenedChests, ['1,64,0'], 'Must NOT open chest #2 after chest #1 close is unconfirmed');

  // 6. R2-4 (helpers.acquireItemOrGear): stops peeking chest #2 immediately when chest #1 close is unconfirmed!
  const acqOpened = [];
  const acqCloseUnconfMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: {}, equipment: {}, emptySlots: 36 };
      if (what === 'containers') return { containers: [] };
      return {
        id: 26,
        type: 'generic_9x3',
        isPlayerInventory: false,
        inventoryStart: 27,
        windowGeneration: 1,
        containerSlots: [],
        playerSlots: [],
      };
    },
    find: async ({ kind }) => kind === 'blocks'
      ? [
          { block: 'chest', pos: { x: 1, y: 64, z: 0 }, distance: 1 },
          { block: 'chest', pos: { x: 2, y: 64, z: 0 }, distance: 2 },
        ]
      : [],
    use: async (args) => {
      acqOpened.push(`${args.aim.pos.x},${args.aim.pos.y},${args.aim.pos.z}`);
      return { status: 'ok', window: { id: 26, generation: 1, type: 'generic_9x3' }, effects: 'confirmed' };
    },
    window: async (args) => args.action === 'close'
      ? { status: 'unconfirmed', reason: 'chest_close_unconfirmed', effects: 'unknown' }
      : { status: 'ok', effects: 'confirmed' },
    move: async () => ({ status: 'ok', reached: true, pos: { x: 1, y: 64, z: 0 }, effects: 'confirmed' }),
  };
  const acqCloseRes = await createHelpers(acqCloseUnconfMc).acquireItemOrGear(
    acqCloseUnconfMc,
    null,
    { item: 'iron_pickaxe', exact: true },
    { allowCraft: false }
  );
  assert.equal(acqCloseRes.ok, false);
  assert.equal(acqCloseRes.fatal, true);
  assert.equal(acqCloseRes.reason, 'chest_close_unconfirmed');
  assert.equal(acqCloseRes.effects, 'unknown');
  assert.deepEqual(acqOpened, ['1,64,0'], 'Must stop peeking further chests after unconfirmed close');

  // 7. R2-4 (sustain + satisfied chest borrow): unconfirmed close AFTER item withdrawal MUST escalate and NEVER open chest #2!
  const sustainArmorOpened = [];
  let sustainBag = {};
  const sustainArmorMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: { ...sustainBag }, equipment: {}, emptySlots: 34, health: 20, food: 20 };
      if (what === 'containers') return { containers: [] };
      return {
        id: 27,
        type: 'generic_9x3',
        isPlayerInventory: false,
        inventoryStart: 27,
        windowGeneration: 1,
        containerSlots: [{ slot: 0, name: 'iron_helmet', count: 1 }],
        playerSlots: [],
      };
    },
    find: async ({ kind }) => kind === 'blocks'
      ? [
          { block: 'chest', pos: { x: 1, y: 64, z: 0 }, distance: 1 },
          { block: 'chest', pos: { x: 2, y: 64, z: 0 }, distance: 2 },
        ]
      : [],
    use: async (args) => {
      sustainArmorOpened.push(`${args.aim.pos.x},${args.aim.pos.y},${args.aim.pos.z}`);
      return { status: 'ok', window: { id: 27, generation: 1, type: 'generic_9x3' }, effects: 'confirmed' };
    },
    window: async (args) => {
      if (args.action === 'close') return { status: 'unconfirmed', reason: 'chest_close_unconfirmed', effects: 'unknown' };
      sustainBag.iron_helmet = 1;
      return { status: 'ok', count: 1, effects: 'confirmed' };
    },
    equip: async () => ({ status: 'ok', effects: 'confirmed' }),
    move: async () => ({ status: 'ok', reached: true, pos: { x: 1, y: 64, z: 0 }, effects: 'confirmed' }),
  };
  const sustainArmorRes = await PLAYBOOK_MODULES.sustain.run(
    { needs: ['armor'], maxCrafts: 0, silent: true },
    { mc: sustainArmorMc, helpers: createHelpers(sustainArmorMc) }
  );
  assert.equal(sustainArmorRes.status, 'escalate', 'sustain must escalate when borrowed chest close is unconfirmed');
  assert.equal(sustainArmorRes.reason, 'chest_close_unconfirmed');
  assert.equal(sustainArmorRes.effects, 'unknown');
  assert.deepEqual(sustainArmorOpened, ['1,64,0'], 'sustain must NOT open chest #2 after chest #1 close is unconfirmed');

  // 8. R2-4 (closeWindowChecked throw path): a close error without uncertainty evidence blocks further windows without inventing unknown effects.
  const throwCloseOpened = [];
  const throwCloseMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: {}, emptySlots: 30 };
      if (what === 'containers') return { containers: [] };
      return {
        id: 28,
        type: 'generic_9x3',
        isPlayerInventory: false,
        inventoryStart: 27,
        windowGeneration: 1,
        containerSlots: [{ slot: 0, name: 'iron_ingot', count: 1 }],
        playerSlots: [],
      };
    },
    find: async () => [
      { block: 'chest', pos: { x: 1, y: 64, z: 0 }, distance: 1 },
      { block: 'chest', pos: { x: 2, y: 64, z: 0 }, distance: 2 },
    ],
    use: async (args) => {
      throwCloseOpened.push(`${args.aim.pos.x},${args.aim.pos.y},${args.aim.pos.z}`);
      return { status: 'ok', window: { id: 28, generation: 1, type: 'generic_9x3' }, effects: 'confirmed' };
    },
    window: async (args) => {
      if (args.action === 'close') {
        const err = new Error('Close sync timed out');
        err.code = 'TIMEOUT';
        throw err;
      }
      return { status: 'ok', count: 1, effects: 'confirmed' };
    },
    move: async () => ({ status: 'ok', reached: true, pos: { x: 1, y: 64, z: 0 }, effects: 'confirmed' }),
  };
  const throwCloseRes = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'fetch', items: [{ item: 'iron_ingot', count: 2 }], silent: true },
    { mc: throwCloseMc, helpers: createHelpers(throwCloseMc) }
  );
  assert.equal(throwCloseRes.status, 'escalate', 'A failed close must block further transfers');
  assert.equal(throwCloseRes.reason, 'timeout');
  assert.equal(throwCloseRes.effects, 'confirmed');
  assert.equal(throwCloseRes.confirmed, 1);
  assert.deepEqual(throwCloseOpened, ['1,64,0'], 'Must NOT open chest #2 after close throws TIMEOUT');
});

test('W2-D repro 1 (helpers): direct moveSegmented default, strict retry progression, L1025 arrival, no eyeDist shortcut, double-chest live partner, Stage 2 wait skip, W1-A SAFE_FOODS_RANKED', async () => {
  // 1a. Default moveSegmented without segmentDist submits final target directly with 0 box probes.
  const directMoves = [];
  let directBoxCalls = 0;
  const directMc = {
    observe: async ({ what }) => {
      if (what === 'box') directBoxCalls++;
      return { pos: { x: 0, y: 64, z: 0 } };
    },
    move: async (args) => {
      validateCapabilityArgs('mc.move', args);
      directMoves.push(args);
      return { status: 'ok', reached: true, pos: args.to, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
    },
  };
  const directRes = await createHelpers(directMc).moveSegmented({ x: 40, y: 64, z: 0 });
  assert.equal(directRes.reached, true);
  assert.equal(directMoves.length, 1);
  assert.deepEqual(directMoves[0].to, { x: 40, y: 64, z: 0 });
  assert.equal(directBoxCalls, 0);

  // 1b. Explicit segmentDist retries strictly increase range (2.5 -> 3.5 -> 4.5, no duplicate 3.5).
  const retryRanges = [];
  const segRetryMc = {
    observe: async ({ what, min, max }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 } };
      const sx = max.x - min.x + 1;
      const sy = max.y - min.y + 1;
      const sz = max.z - min.z + 1;
      const rle = [];
      for (let y = min.y; y <= max.y; y++) rle.push([y <= 63 ? 0 : 1, sx * sz]);
      return { min, max, size: { x: sx, y: sy, z: sz }, palette: ['stone', 'air'], rle, complete: true };
    },
    move: async (args) => {
      retryRanges.push(args.range);
      if (retryRanges.length <= 2) {
        return { status: 'blocked', dispatch: 'notSent', reached: false, reason: 'no_path', pos: { x: 0, y: 64, z: 0 }, effects: 'confirmed' };
      }
      return { status: 'ok', reached: true, pos: { x: 45, y: 64, z: 0 }, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
    },
  };
  const segRetryRes = await createHelpers(segRetryMc).moveSegmented({ x: 45, y: 64, z: 0 }, { segmentDist: 20 });
  assert.equal(segRetryRes.reached, true);
  assert.deepEqual(retryRanges.slice(0, 3), [2.5, 3.5, 4.5]);

  // 1c. Explicit segmentDist never re-emits the bot's own current cell as an intermediate hop.
  const selfCellTargets = [];
  const selfCellMc = {
    observe: async ({ what, min, max }) => {
      if (what === 'state') return { pos: { x: 0.5, y: 64, z: 0.5 } };
      // Only (0, 64, 0) has a solid floor inside the small probed box around interp=(2.5,64,0.5)
      const sx = max.x - min.x + 1;
      const sy = max.y - min.y + 1;
      const sz = max.z - min.z + 1;
      const rle = [];
      for (let y = min.y; y <= max.y; y++) {
        for (let z = min.z; z <= max.z; z++) {
          for (let x = min.x; x <= max.x; x++) {
            const isStartFloor = x === 0 && y === 63 && z === 0;
            const isAir = y >= 64;
            rle.push([isStartFloor ? 0 : (isAir ? 1 : 1), 1]);
          }
        }
      }
      return { min, max, size: { x: sx, y: sy, z: sz }, palette: ['stone', 'air'], rle, complete: true };
    },
    move: async (args) => {
      selfCellTargets.push(args.to);
      if (Math.floor(args.to.x) === 0 && Math.floor(args.to.z) === 0) {
        return { status: 'ok', reached: true, pos: { x: 0.5, y: 64, z: 0.5 }, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
      }
      return { status: 'ok', reached: true, pos: args.to, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
    },
  };
  const selfCellRes = await createHelpers(selfCellMc).moveSegmented({ x: 8.5, y: 64, z: 0.5 }, { segmentDist: 2 });
  assert.equal(selfCellRes.reached, true);
  assert.equal(
    selfCellTargets.some((p) => Math.floor(p.x) === 0 && Math.floor(p.z) === 0),
    false,
    `Must never re-emit bot own cell: ${JSON.stringify(selfCellTargets)}`
  );

  // 1d. L1025 relaxed-range arrival for opts.to never fakes arrival short of rawRange, and finishes reached:true only after final exact-range hop.
  let relaxShortCalls = 0;
  const relaxShortMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 } }),
    move: async (args) => {
      relaxShortCalls++;
      if (args.range <= 1.5) {
        const at = relaxShortCalls === 1 ? { x: 0, y: 64, z: 0 } : { x: 1.0, y: 64, z: 0 };
        return { status: 'blocked', dispatch: 'notSent', reached: false, reason: 'out_of_reach', pos: at, effects: 'confirmed' };
      }
      return { status: 'ok', reached: true, pos: { x: 1.0, y: 64, z: 0 }, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
    },
  };
  const relaxShortRes = await createHelpers(relaxShortMc).moveSegmented({ x: 3, y: 64, z: 0 }, { range: 1.5, route: 'safe' });
  assert.equal(relaxShortRes.status, 'blocked');
  assert.equal(relaxShortRes.reached, false);
  assert.equal(relaxShortRes.reason, 'out_of_reach');

  let relaxArriveCalls = 0;
  const relaxToMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 } }),
    move: async (args) => {
      relaxArriveCalls++;
      if (relaxArriveCalls === 1) {
        return { status: 'blocked', dispatch: 'notSent', reached: false, reason: 'out_of_reach', pos: { x: 0, y: 64, z: 0 }, effects: 'confirmed' };
      }
      if (relaxArriveCalls === 2) {
        assert.ok(args.range > 1.5);
        return { status: 'ok', reached: true, pos: { x: 1.0, y: 64, z: 0 }, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
      }
      assert.equal(args.range, 1.5);
      return { status: 'ok', reached: true, pos: { x: 1.8, y: 64, z: 0 }, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
    },
  };
  const relaxToRes = await createHelpers(relaxToMc).moveSegmented({ x: 3, y: 64, z: 0 }, { range: 1.5, route: 'safe' });
  assert.equal(relaxToRes.status, 'ok');
  assert.equal(relaxToRes.reached, true);
  assert.equal(relaxArriveCalls, 3);

  // 1e. No fake eyeDist <= 4.5 shortcut for opts.near when distance > rawRange.
  let nearMoveCalls = 0;
  const nearNoShortcutMc = {
    observe: async () => ({ pos: { x: 0.5, y: 64, z: 0.5 } }),
    move: async () => {
      nearMoveCalls++;
      return { status: 'ok', reached: true, pos: { x: 2.0, y: 64, z: 0.5 }, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
    },
  };
  const nearRes = await createHelpers(nearNoShortcutMc).moveSegmented(
    { x: 3, y: 64, z: 0 },
    { near: { x: 3, y: 64, z: 0 }, range: 1.5, route: 'safe' }
  );
  assert.equal(nearRes.reached, true);
  assert.equal(nearMoveCalls, 1, 'Must call mc.move({ near }) instead of fake eyeDist <= 4.5 shortcut');

  // 1f. Live window partnerPos beats stale knownPartner; adjacent independent single chest is never skipped; unreachable half A leaves half B openable.
  const openedLivePartner = [];
  let curLiveKey = null;
  const livePartnerMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 2, y: 64, z: 0 }, health: 20, food: 20, inventory: {}, equipment: {}, emptySlots: 30 };
      if (what === 'containers') {
        return {
          containers: [{
            pos: { x: 3, y: 64, z: 0 },
            partnerPos: { x: 3, y: 64, z: 1 }, // stale memory pointing at adjacent single chest!
            containerType: 'chest',
            stale: true,
            items: [],
          }],
        };
      }
      return {
        id: 31,
        type: curLiveKey === '3,64,0' ? 'generic_9x6' : 'generic_9x3',
        isPlayerInventory: false,
        inventoryStart: curLiveKey === '3,64,0' ? 54 : 27,
        windowGeneration: 1,
        ...(curLiveKey === '3,64,0' ? { partnerPos: { x: 4, y: 64, z: 0 } } : {}),
        containerSlots: curLiveKey === '3,64,1' ? [{ slot: 0, name: 'iron_sword', count: 1 }] : [],
        playerSlots: [],
      };
    },
    find: async ({ kind }) => kind === 'blocks'
      ? [
          { block: 'chest', pos: { x: 3, y: 64, z: 0 }, distance: 1 },
          { block: 'chest', pos: { x: 3, y: 64, z: 1 }, distance: 1.4 },
          { block: 'chest', pos: { x: 4, y: 64, z: 0 }, distance: 2 },
        ]
      : [],
    use: async (args) => {
      curLiveKey = `${args.aim.pos.x},${args.aim.pos.y},${args.aim.pos.z}`;
      openedLivePartner.push(curLiveKey);
      return {
        status: 'ok',
        window: {
          id: 31,
          generation: 1,
          ...(curLiveKey === '3,64,0' ? { partnerPos: { x: 4, y: 64, z: 0 } } : {}),
        },
        effects: 'confirmed',
      };
    },
    window: async (args) => {
      if (args.action === 'quickMove' && curLiveKey === '3,64,1') {
        return { status: 'ok', count: 1, effects: 'confirmed' };
      }
      return { status: 'ok', effects: 'confirmed' };
    },
    move: async () => ({ status: 'ok', reached: true, pos: { x: 2, y: 64, z: 0 }, effects: 'confirmed' }),
  };
  let invWeaponDone = false;
  const origObs = livePartnerMc.observe;
  livePartnerMc.observe = async (arg) => {
    const r = await origObs(arg);
    if (arg.what === 'state' && invWeaponDone) r.inventory = { iron_sword: 1 };
    return r;
  };
  const origWin = livePartnerMc.window;
  livePartnerMc.window = async (args) => {
    const r = await origWin(args);
    if (args.action === 'quickMove' && curLiveKey === '3,64,1') invWeaponDone = true;
    return r;
  };
  const livePartnerAcq = await createHelpers(livePartnerMc).acquireItemOrGear(livePartnerMc, null, { kind: 'weapon', minRank: 1 }, { allowCraft: false });
  assert.equal(livePartnerAcq.ok, true);
  assert.equal(openedLivePartner.includes('3,64,1'), true, 'Must not skip independent adjacent single chest on stale partner memory');
  assert.equal(openedLivePartner.includes('4,64,0'), false, 'Must skip true live partner (4,64,0)');

  // When half A (3,64,0) is blocked by no_path, half B (4,64,0) remains openable.
  const halfBOpened = [];
  let halfBHasSword = false;
  const halfBlockedMc = {
    observe: async ({ what }) => {
      if (what === 'state') {
        return {
          pos: { x: -2, y: 64, z: 0 },
          health: 20,
          food: 20,
          inventory: halfBHasSword ? { iron_sword: 1 } : {},
          equipment: {},
          emptySlots: 30,
        };
      }
      if (what === 'containers') {
        return {
          containers: [{
            pos: { x: 3, y: 64, z: 0 },
            partnerPos: { x: 4, y: 64, z: 0 },
            containerType: 'chest',
            stale: true,
            items: [{ slot: 0, name: 'iron_sword', count: 1 }],
          }],
        };
      }
      return {
        id: 32,
        type: 'generic_9x6',
        isPlayerInventory: false,
        inventoryStart: 54,
        windowGeneration: 1,
        partnerPos: { x: 3, y: 64, z: 0 },
        containerSlots: [{ slot: 0, name: 'iron_sword', count: 1 }],
        playerSlots: [],
      };
    },
    find: async ({ kind }) => kind === 'blocks'
      ? [
          { block: 'chest', pos: { x: 3, y: 64, z: 0 }, distance: 5 },
          { block: 'chest', pos: { x: 4, y: 64, z: 0 }, distance: 6 },
        ]
      : [],
    move: async (args) => {
      const target = args.near ?? args.to;
      if (target && Math.floor(target.x) === 3) {
        return { status: 'blocked', reached: false, reason: 'no_path', pos: { x: -2, y: 64, z: 0 }, effects: 'confirmed' };
      }
      return { status: 'ok', reached: true, pos: { x: 4, y: 64, z: 1 }, effects: 'confirmed' };
    },
    use: async (args) => {
      halfBOpened.push(`${args.aim.pos.x},${args.aim.pos.y},${args.aim.pos.z}`);
      return { status: 'ok', window: { id: 32, generation: 1, partnerPos: { x: 3, y: 64, z: 0 } }, effects: 'confirmed' };
    },
    window: async (args) => {
      if (args.action === 'quickMove') halfBHasSword = true;
      return { status: 'ok', count: 1, effects: 'confirmed' };
    },
  };
  const halfBRes = await createHelpers(halfBlockedMc).acquireItemOrGear(halfBlockedMc, null, { kind: 'weapon', minRank: 1 }, { allowCraft: false });
  assert.equal(halfBRes.ok, true);
  assert.deepEqual(halfBOpened, ['4,64,0']);

  // 1g. Stage 2 skips 250ms wait when mc.move returns collected:true or target_missing / collected_by_other.
  for (const moveRes of [
    { status: 'ok', reached: true, collected: true, pos: { x: 1, y: 64, z: 0 }, effects: 'confirmed' },
    { status: 'blocked', reached: false, reason: 'target_missing', pos: { x: 0, y: 64, z: 0 }, effects: 'confirmed' },
    { status: 'blocked', reached: false, reason: 'collected_by_other', pos: { x: 0, y: 64, z: 0 }, effects: 'confirmed' },
  ]) {
    let waitCalls = 0;
    const dropMc = {
      observe: async () => ({
        pos: { x: 0, y: 64, z: 0 },
        inventory: moveRes.collected ? { iron_pickaxe: 1 } : {},
        equipment: {},
        emptySlots: 30,
      }),
      find: async ({ kind }) => kind === 'drops' ? [{ id: 101, item: 'iron_pickaxe', pos: { x: 2, y: 64, z: 0 }, distance: 2 }] : [],
      move: async () => moveRes,
      wait: async () => { waitCalls++; return { status: 'ok', effects: 'confirmed' }; },
    };
    await createHelpers(dropMc).acquireItemOrGear(dropMc, null, { item: 'iron_pickaxe', exact: true }, { allowChestSearch: false, allowCraft: false });
    assert.equal(waitCalls, 0, `Stage 2 must skip 250ms wait for ${JSON.stringify(moveRes)}`);
  }

  // 1h. W1-A SAFE_FOODS_RANKED via getCatalog() includes honey_bottle and glow_berries.
  const h = createHelpers(null);
  assert.equal(h.SAFE_FOODS.includes('honey_bottle'), true);
  assert.equal(h.SAFE_FOODS.includes('glow_berries'), true);
  assert.equal(h.pickSafeFood({ inventory: { honey_bottle: 2 } }), 'honey_bottle');
});

test('W2-D repro 2 (gather): body-led excavation, live stance recovery, and nearest drop sweep', async () => {
  // 2a. The body opens the buried work face before gather digs the ore.
  const peelBody = new FakeBodyAdapter({
    position: { x: 0.5, y: 64, z: 0.5 },
    inventory: { iron_pickaxe: 1 },
    navigationMode: 'engine',
  });
  peelBody.connect('local', 1);
  for (let x = -2; x <= 8; x++) {
    for (let z = -3; z <= 3; z++) {
      peelBody.setBlock({ x, y: 63, z }, 'bedrock');
    }
  }
  peelBody.setBlock({ x: 2, y: 64, z: 0 }, 'iron_ore');
  // The second ore has a stone face and bedrock on its other sides.
  peelBody.setBlock({ x: 6, y: 64, z: 0 }, 'stone');
  peelBody.setBlock({ x: 6, y: 65, z: 0 }, 'stone');
  peelBody.setBlock({ x: 7, y: 64, z: 0 }, 'iron_ore');
  peelBody.setBlock({ x: 7, y: 65, z: 0 }, 'bedrock');
  peelBody.setBlock({ x: 7, y: 64, z: 1 }, 'bedrock');
  peelBody.setBlock({ x: 7, y: 64, z: -1 }, 'bedrock');
  peelBody.setBlock({ x: 8, y: 64, z: 0 }, 'bedrock');

  const origPeelExec = peelBody.execute.bind(peelBody);
  const peelCtx = makeBodyCtx(peelBody);
  const peelDigs = [];
  const peelMoves = [];
  const peelMc = Object.fromEntries(
    ['observe', 'find', 'wait', 'look', 'control', 'move', 'equip', 'use', 'dig', 'attack', 'drop', 'window', 'say']
      .map((k) => [k, async (args) => {
        if (k === 'dig') {
          peelDigs.push(coordKey(args.pos));
          if (args.pos.x === 7) assert.equal(peelBody.blockAt({ x: 6, y: 64, z: 0 }), 'air');
        }
        const r = await origPeelExec(`mc.${k}`, args, peelCtx);
        if (k === 'move' && args.work) peelMoves.push([args.route, r.edits.broken]);
        peelBody.collectNearbyDrops();
        return r;
      }])
  );
  const peelRes = await PLAYBOOK_MODULES.gather.run(
    { item: 'raw_iron', net_gain: 2, radius: 16, route: 'wilderness', maxBreakBudget: 8, maxPlaceBudget: 0 },
    { mc: peelMc, helpers: createHelpers(peelMc), checkpoint: (c) => c, emit: async () => {}, budget: { nearLimit: () => false } }
  );
  assert.equal(peelRes.status, 'ok', JSON.stringify(peelRes));
  assert.equal(peelBody.blockAt({ x: 7, y: 64, z: 0 }), 'air');
  assert.deepEqual(peelDigs, ['2,64,0', '7,64,0']);
  assert.ok(peelMoves.some(([route, broken]) => route === 'wilderness' && broken > 0));

  // 2b. Stance recovery takes one verified step and uses local block reads, not box scans.
  let boxObserveCount = 0;
  let coalCount = 0;
  let digCalls = 0;
  let stanceMoves = 0;
  let stanceRecovered = false;
  const veinBlocks = new Set(['2,64,0', '2,65,0', '3,64,0']);
  const stanceMc = {
    observe: async ({ what, positions }) => {
      if (what === 'window') return { playerSlots: [{ name: 'iron_pickaxe', slot: 36 }] };
      if (what === 'state') {
        return { pos: { x: stanceRecovered ? 1.5 : 0.5, y: 64, z: 0.5 }, food: 20, inventory: { iron_pickaxe: 1, coal: coalCount }, emptySlots: 30 };
      }
      if (what === 'blocks') {
        return {
          blocks: positions.map((p) => {
            const k = `${p.x},${p.y},${p.z}`;
            return { pos: p, state: 'known', block: p.y <= 63 ? 'stone' : (veinBlocks.has(k) ? 'coal_ore' : 'air') };
          }),
        };
      }
      boxObserveCount++;
      assert.fail(`unexpected observe ${what}`);
    },
    find: async ({ kind }) => {
      if (kind === 'blocks') {
        const remaining = [...veinBlocks].map((k) => {
          const [x, y, z] = k.split(',').map(Number);
          return { block: 'coal_ore', pos: { x, y, z }, samplePos: { x, y, z }, count: veinBlocks.size, distance: Math.hypot(x, z) };
        });
        return remaining;
      }
      return [];
    },
    dig: async ({ pos }) => {
      digCalls++;
      if (digCalls === 1 && !stanceRecovered) {
        return { status: 'blocked', dispatch: 'notSent', reason: 'no_approach_stance', effects: 'confirmed' };
      }
      veinBlocks.delete(`${pos.x},${pos.y},${pos.z}`);
      coalCount++;
      return { status: 'ok', broken: true, effects: 'confirmed' };
    },
    move: async ({ work }) => {
      stanceMoves++;
      stanceRecovered = stanceMoves > 1;
      return workReached(work, { x: stanceRecovered ? 1.5 : 0.5, y: 64, z: 0.5 });
    },
    wait: async () => ({ status: 'ok', effects: 'confirmed' }),
  };
  const stanceRes = await PLAYBOOK_MODULES.gather.run(
    { item: 'coal', net_gain: 3, radius: 16 },
    { mc: stanceMc, helpers: createHelpers(stanceMc), checkpoint: (c) => c, emit: async () => {}, budget: { nearLimit: () => false } }
  );
  assert.equal(stanceRes.status, 'ok', JSON.stringify(stanceRes));
  assert.equal(stanceRecovered, true);
  assert.equal(digCalls, 4);
  assert.equal(boxObserveCount, 0);

  // 2c. sweepDrops sorts nearest from live snap.pos and skips 250ms wait when collected:true or target_missing.
  let sweepWaitCalls = 0;
  const sweepOrder = [];
  let sweptAll = false;
  const sweepMc = {
    observe: async () => ({
      pos: { x: 0, y: 64, z: 0 },
      food: 20,
      inventory: { iron_pickaxe: 1, coal: sweptAll ? 2 : 0 },
      emptySlots: 30,
    }),
    find: async ({ kind }) => {
      if (kind === 'drops' && !sweptAll) {
        return [
          { id: 202, item: 'coal', pos: { x: 10, y: 64, z: 0 }, distance: 10 },
          { id: 201, item: 'coal', pos: { x: 2, y: 64, z: 0 }, distance: 2 },
        ];
      }
      return [];
    },
    move: async (args) => {
      sweepOrder.push(args.entityId);
      if (args.entityId === 202) sweptAll = true;
      return { status: 'ok', reached: true, collected: true, pos: args.entityId === 201 ? { x: 2, y: 64, z: 0 } : { x: 10, y: 64, z: 0 }, effects: 'confirmed' };
    },
    wait: async () => { sweepWaitCalls++; return { status: 'ok', effects: 'confirmed' }; },
  };
  const sweepRes = await PLAYBOOK_MODULES.gather.run(
    { item: 'coal', net_gain: 2, radius: 16 },
    { mc: sweepMc, helpers: createHelpers(sweepMc), checkpoint: (c) => c, emit: async () => {}, budget: { nearLimit: () => false } }
  );
  assert.equal(sweepRes.status, 'ok');
  assert.deepEqual(sweepOrder, [201, 202]);
  assert.equal(sweepWaitCalls, 0);
});

test('W2-D repro 3 (doors): authorized indoor wooden door passage with wilderness(maxBreak:0, maxPlace:0)', async () => {
  // Real FakeBodyAdapter room completely sealed except for closed oak_door at (2,64,0)/(2,65,0) with chest at (5,64,0).
  const doorBody = new FakeBodyAdapter({
    position: { x: 0.5, y: 64, z: 0.5 },
    inventory: {},
  });
  doorBody.connect('local', 1);
  for (let x = -2; x <= 7; x++) {
    for (let z = -3; z <= 3; z++) {
      doorBody.setBlock({ x, y: 63, z }, 'stone');
      const isOuterWall = x === -2 || x === 7 || z === -3 || z === 3;
      const isDividerWall = x === 2 && z !== 0;
      if (isOuterWall || isDividerWall) {
        doorBody.setBlock({ x, y: 64, z }, 'oak_planks');
        doorBody.setBlock({ x, y: 65, z }, 'oak_planks');
        doorBody.setBlock({ x, y: 66, z }, 'oak_planks');
      }
    }
  }
  doorBody.setBlock({ x: 2, y: 64, z: 0 }, { name: 'oak_door', properties: { half: 'lower', open: false, facing: 'east' } });
  doorBody.setBlock({ x: 2, y: 65, z: 0 }, { name: 'oak_door', properties: { half: 'upper', open: false, facing: 'east' } });
  doorBody.setBlock({ x: 2, y: 66, z: 0 }, 'oak_planks');
  doorBody.setBlock({ x: 5, y: 64, z: 0 }, 'chest');
  const origDoorNavHost = doorBody.navigationHost.bind(doorBody);
  doorBody.navigationHost = (ctx) => {
    const h = origDoorNavHost(ctx);
    return {
      ...h,
      rawBlock: (p) => ({ name: doorBody.blockAt(p), position: p, properties: doorBody.blockProperties(p) }),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      useDoor: async (p) => {
        const t = doorBody.terrain();
        const baseY = t.at(p)?.properties?.half === 'upper' ? p.y - 1 : p.y;
        for (const y of [baseY, baseY + 1]) {
          const q = { x: p.x, y, z: p.z };
          const cur = t.at(q);
          const properties = { ...cur.properties, open: true };
          const desc = t.describe({ name: cur.name, properties });
          doorBody.setBlock(q, { name: cur.name, properties });
          queueMicrotask(() => doorBody.emit('serverBlock', {
            pos: q, epoch: doorBody.epoch, state: cur.name, stateId: desc.stateId, properties,
          }));
        }
        return true;
      },
    };
  };

  const doorExec = makeFakeDispatch(doorBody);
  const doorMoveRoutes = [];
  let doorChestCount = 4;
  let doorPlayerIron = 0;
  const doorMc = Object.fromEntries(
    ['observe', 'find', 'wait', 'look', 'control', 'move', 'equip', 'use', 'dig', 'attack', 'drop', 'window', 'say']
      .map((k) => [k, async (args) => {
        if (k === 'move') doorMoveRoutes.push({ route: args.route, maxBreak: args.maxBreak ?? null, maxPlace: args.maxPlace ?? null });
        if (k === 'observe' && args.what === 'state') {
          const s = await doorExec('mc.observe', args);
          return { ...s, inventory: { ...s.inventory, ...(doorPlayerIron > 0 ? { iron_ingot: doorPlayerIron } : {}) } };
        }
        if (k === 'observe' && args.what === 'window') {
          return {
            id: 41,
            type: 'generic_9x3',
            isPlayerInventory: false,
            inventoryStart: 27,
            windowGeneration: 1,
            containerSlots: doorChestCount > 0 ? [{ slot: 0, name: 'iron_ingot', count: doorChestCount, maxStackSize: 64 }] : [],
            playerSlots: [],
          };
        }
        if (k === 'use' && args.via === 'block' && args.want?.window) {
          return { status: 'ok', window: { id: 41, generation: 1, type: 'generic_9x3' }, effects: 'confirmed' };
        }
        if (k === 'window') {
          if (args.action === 'move' || args.action === 'quickMove') {
            const count = args.count ?? doorChestCount;
            doorChestCount -= count;
            doorPlayerIron += count;
            return { status: 'ok', count, effects: 'confirmed' };
          }
          return { status: 'ok', effects: 'confirmed' };
        }
        return await doorExec(`mc.${k}`, args);
      }])
  );
  const fetchDoorRes = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'fetch', item: 'iron_ingot', count: 4, chestPos: { x: 5, y: 64, z: 0 } },
    { mc: doorMc, helpers: createHelpers(doorMc), budget: { nearLimit: () => false } }
  );
  assert.equal(fetchDoorRes.status, 'ok', JSON.stringify(fetchDoorRes));
  assert.equal(fetchDoorRes.confirmed, 4);
  assert.equal(doorMoveRoutes[0].route, 'safe', 'Initial attempt preserves safe default');
  assert.equal(doorMoveRoutes[0].maxBreak, 0, 'Safe wooden door passage keeps maxBreak: 0');
  assert.equal(doorMoveRoutes[0].maxPlace, 0, 'Safe wooden door passage keeps maxPlace: 0');
  assert.equal(
    doorMoveRoutes.every((m) => m.route === 'safe' && m.maxBreak === 0 && m.maxPlace === 0),
    true,
    `V6.1 safe route opens wooden doors directly without needing wilderness fallback: ${JSON.stringify(doorMoveRoutes)}`
  );
});

test('W2-D repro 4 (produce): hopper-under-furnace guard and auto recipe reuse', async () => {
  // 4a. Auto-select skips furnace with hopper underneath and picks clean furnace.
  let openedAutoPos = null;
  const hopperAutoMc = {
    observe: async ({ what, positions }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: { raw_iron: 2, coal: 1 } };
      if (what === 'blocks') {
        return {
          blocks: positions.map((pos) => ({
            pos,
            state: 'known',
            block: pos.x === 1 && pos.y === 63 ? 'hopper' : 'stone',
          })),
        };
      }
      return {
        id: 51,
        type: 'furnace',
        isPlayerInventory: false,
        inventoryStart: 3,
        windowGeneration: 1,
        properties: { 0: 200 },
        containerSlots: [{ slot: 2, name: 'iron_ingot', count: 2 }],
        playerSlots: [],
      };
    },
    find: async ({ kind }) => kind === 'blocks'
      ? [
          { block: 'furnace', pos: { x: 1, y: 64, z: 0 }, distance: 1 },
          { block: 'furnace', pos: { x: 3, y: 64, z: 0 }, distance: 3 },
        ]
      : [],
    use: async (args) => {
      openedAutoPos = args.aim.pos;
      return { status: 'ok', window: { id: 51, generation: 1, type: 'furnace' }, effects: 'confirmed' };
    },
    wait: async () => ({ status: 'ok', effects: 'confirmed' }),
    window: async () => ({ status: 'ok', count: 2, effects: 'confirmed' }),
  };
  const hopperAutoRes = await PLAYBOOK_MODULES.produce.run(
    { method: 'smelt', input: 'raw_iron', count: 2, pollMs: 1 },
    { mc: hopperAutoMc, helpers: createHelpers(hopperAutoMc), budget: { nearLimit: () => false } }
  );
  assert.equal(hopperAutoRes.status, 'ok');
  assert.deepEqual(openedAutoPos, { x: 3, y: 64, z: 0 });

  // 4b. Explicit furnacePos with hopper underneath escalates hopper_attached_furnace without mc.use.
  let explicitHopperUse = 0;
  const hopperExplicitMc = {
    observe: async ({ what, positions }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: { raw_iron: 2, coal: 1 } };
      return {
        blocks: positions.map((pos) => ({
          pos,
          state: 'known',
          block: pos.y === 63 ? 'hopper' : 'furnace',
        })),
      };
    },
    use: async () => { explicitHopperUse++; return { status: 'ok', effects: 'confirmed' }; },
  };
  const hopperExplicitRes = await PLAYBOOK_MODULES.produce.run(
    { method: 'smelt', input: 'raw_iron', count: 2, furnacePos: { x: 1, y: 64, z: 0 } },
    { mc: hopperExplicitMc, helpers: createHelpers(hopperExplicitMc), budget: { nearLimit: () => false } }
  );
  assert.equal(hopperExplicitRes.status, 'escalate');
  assert.equal(hopperExplicitRes.reason, 'hopper_attached_furnace');
  assert.equal(explicitHopperUse, 0);

  // 4c. Auto mode reuses initial recipes query instead of calling mc.find('recipes') twice.
  let recipeFindCalls = 0;
  let planks = 0;
  const autoReuseMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 }, inventory: { oak_log: 1, oak_planks: planks } }),
    find: async ({ kind }) => {
      if (kind === 'recipes') {
        recipeFindCalls++;
        return { recipes: [{ item: 'oak_planks', yield: 4, requiresTable: false }] };
      }
      return [];
    },
    window: async () => { planks += 4; return { status: 'ok', crafted: 4, effects: 'confirmed' }; },
  };
  const autoReuseRes = await PLAYBOOK_MODULES.produce.run(
    { item: 'oak_planks', count: 4 },
    { mc: autoReuseMc, helpers: createHelpers(autoReuseMc), budget: { nearLimit: () => false } }
  );
  assert.equal(autoReuseRes.status, 'ok');
  assert.equal(recipeFindCalls, 1, `Expected 1 recipe lookup in auto mode, got ${recipeFindCalls}`);
});

test('W2-D repro 5 (sustain): single-visit food batch, weapon minToolTier upgrade, single-visit gear batch', async () => {
  // 5a. Food deficit pulls a batch in ONE chest visit instead of count:1 x 4 reopens.
  let foodChestOpens = 0;
  let foodMoves = [];
  let chestBread = 10;
  let bagBread = 0;
  let foodLvl = 4;
  const foodBatchMc = {
    observe: async ({ what }) => {
      if (what === 'state') {
        return {
          pos: { x: 0, y: 64, z: 0 },
          health: 20,
          food: foodLvl,
          inventory: bagBread > 0 ? { bread: bagBread } : {},
          equipment: {},
          emptySlots: 30,
        };
      }
      if (what === 'containers') {
        return {
          containers: [{
            pos: { x: 1, y: 64, z: 0 },
            containerType: 'chest',
            stale: false,
            items: chestBread > 0 ? [{ slot: 0, name: 'bread', count: chestBread }] : [],
          }],
        };
      }
      return {
        id: 61,
        type: 'generic_9x3',
        isPlayerInventory: false,
        inventoryStart: 27,
        windowGeneration: 1,
        containerSlots: chestBread > 0 ? [{ slot: 0, name: 'bread', count: chestBread, maxStackSize: 64 }] : [],
        playerSlots: [],
      };
    },
    find: async () => [],
    use: async (args) => {
      if (args.via === 'block') {
        foodChestOpens++;
        return { status: 'ok', window: { id: 61, generation: 1, type: 'generic_9x3' }, effects: 'confirmed' };
      }
      bagBread--;
      foodLvl = Math.min(20, foodLvl + 5);
      return { status: 'ok', effects: 'confirmed' };
    },
    equip: async () => ({ status: 'ok', equipped: true, effects: 'confirmed' }),
    window: async (args) => {
      if (args.action === 'move' || args.action === 'quickMove') {
        const take = args.count ?? chestBread;
        foodMoves.push(take);
        chestBread -= take;
        bagBread += take;
        return { status: 'ok', count: take, effects: 'confirmed' };
      }
      return { status: 'ok', effects: 'confirmed' };
    },
  };
  const foodBatchRes = await PLAYBOOK_MODULES.sustain.run(
    { needs: ['food'], minFood: 14, allowCraft: false },
    { mc: foodBatchMc, helpers: createHelpers(foodBatchMc), budget: { nearLimit: () => false } }
  );
  assert.equal(foodBatchRes.status, 'ok');
  assert.equal(foodChestOpens, 1, `Expected 1 chest open for food batch, got ${foodChestOpens}`);
  assert.ok(foodMoves[0] >= 4);

  // 5b. Weapon honors minToolTier >= 3 (upgrades stone_sword -> iron_sword from chest).
  const wInv = { stone_sword: 1 };
  const wEq = { hand: 'stone_sword' };
  const weaponUpgradeMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, health: 20, food: 20, inventory: { ...wInv }, equipment: { ...wEq }, emptySlots: 30 };
      if (what === 'containers') {
        return {
          containers: [{
            pos: { x: 1, y: 64, z: 0 },
            containerType: 'chest',
            stale: false,
            items: [{ slot: 0, name: 'iron_sword', count: 1 }],
          }],
        };
      }
      return {
        id: 62,
        type: 'generic_9x3',
        isPlayerInventory: false,
        inventoryStart: 27,
        windowGeneration: 1,
        containerSlots: [{ slot: 0, name: 'iron_sword', count: 1, maxStackSize: 1 }],
        playerSlots: [],
      };
    },
    find: async () => [],
    use: async () => ({ status: 'ok', window: { id: 62, generation: 1, type: 'generic_9x3' }, effects: 'confirmed' }),
    window: async (args) => {
      if (args.action === 'quickMove') wInv.iron_sword = 1;
      return { status: 'ok', count: 1, effects: 'confirmed' };
    },
    equip: async ({ item }) => { wEq.hand = item; return { status: 'ok', equipped: true, effects: 'confirmed' }; },
  };
  const weaponUpRes = await PLAYBOOK_MODULES.sustain.run(
    { needs: ['weapon'], minToolTier: 3, maxCrafts: 0 },
    { mc: weaponUpgradeMc, helpers: createHelpers(weaponUpgradeMc), budget: { nearLimit: () => false } }
  );
  assert.equal(weaponUpRes.status, 'ok');
  assert.equal(wEq.hand, 'iron_sword');

  // 5c. Gear batch-acquires armor + weapon + shield from a single chest in 1 open/close visit.
  let gearOpens = 0;
  const gInv = {};
  const gEq = {};
  const gearItems = [
    { slot: 0, name: 'iron_helmet', count: 1, maxStackSize: 1 },
    { slot: 1, name: 'iron_chestplate', count: 1, maxStackSize: 1 },
    { slot: 2, name: 'iron_leggings', count: 1, maxStackSize: 1 },
    { slot: 3, name: 'iron_boots', count: 1, maxStackSize: 1 },
    { slot: 4, name: 'iron_sword', count: 1, maxStackSize: 1 },
    { slot: 5, name: 'shield', count: 1, maxStackSize: 1 },
  ];
  const gearBatchMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, health: 20, food: 20, inventory: { ...gInv }, equipment: { ...gEq }, emptySlots: 30 };
      if (what === 'containers') {
        return {
          containers: [{
            pos: { x: 1, y: 64, z: 0 },
            containerType: 'chest',
            stale: false,
            items: gearItems.map((s) => ({ ...s })),
          }],
        };
      }
      return {
        id: 63,
        type: 'generic_9x3',
        isPlayerInventory: false,
        inventoryStart: 27,
        windowGeneration: 1,
        containerSlots: gearItems.map((s) => ({ ...s })),
        playerSlots: [],
      };
    },
    find: async () => [],
    use: async () => {
      gearOpens++;
      return { status: 'ok', window: { id: 63, generation: 1, type: 'generic_9x3' }, effects: 'confirmed' };
    },
    window: async (args) => {
      if (args.action === 'quickMove') {
        const idx = gearItems.findIndex((s) => s.slot === args.slot);
        if (idx >= 0) {
          const [taken] = gearItems.splice(idx, 1);
          gInv[taken.name] = 1;
          return { status: 'ok', count: 1, effects: 'confirmed' };
        }
      }
      return { status: 'ok', effects: 'confirmed' };
    },
    equip: async ({ item, destination }) => {
      gEq[destination === 'off-hand' ? 'offhand' : destination] = item;
      return { status: 'ok', equipped: true, effects: 'confirmed' };
    },
  };
  const gearBatchRes = await PLAYBOOK_MODULES.sustain.run(
    { needs: ['gear'], maxCrafts: 0 },
    { mc: gearBatchMc, helpers: createHelpers(gearBatchMc), budget: { nearLimit: () => false } }
  );
  assert.equal(gearBatchRes.status, 'ok');
  assert.equal(gearOpens, 1, `Expected 1 chest open for full gear set, got ${gearOpens}`);
  assert.equal(gEq.head, 'iron_helmet');
  assert.equal(gEq.torso, 'iron_chestplate');
  assert.equal(gEq.legs, 'iron_leggings');
  assert.equal(gEq.feet, 'iron_boots');
  assert.equal(gEq.hand, 'iron_sword');
  assert.equal(gEq.offhand, 'shield');
});

test('W2-D repro 6 (transfer & travel): scoreChest distance penalty, full-stack quickMove, travel direct default & follow no chase wait', async () => {
  // 6a. scoreChest distance penalty prefers close chest (2m, 20 free) over far chest (16m, 21 free).
  const scoredOpened = [];
  const scoreDistMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: { cobblestone: 16 }, emptySlots: 30 };
      if (what === 'containers') {
        return {
          containers: [
            { pos: { x: 16, y: 64, z: 0 }, containerType: 'chest', stale: false, slotCount: 27, items: Array.from({ length: 6 }, (_, i) => ({ slot: i, name: 'dirt', count: 64 })) },
            { pos: { x: 2, y: 64, z: 0 }, containerType: 'chest', stale: false, slotCount: 27, items: Array.from({ length: 7 }, (_, i) => ({ slot: i, name: 'dirt', count: 64 })) },
          ],
        };
      }
      return {
        id: 71,
        type: 'generic_9x3',
        isPlayerInventory: false,
        inventoryStart: 27,
        windowGeneration: 1,
        containerSlots: [],
        playerSlots: [{ slot: 9, name: 'cobblestone', count: 16, maxStackSize: 64 }],
      };
    },
    find: async () => [],
    move: async () => ({ status: 'ok', reached: true, pos: { x: 2, y: 64, z: 0 }, effects: 'confirmed' }),
    use: async (args) => {
      scoredOpened.push(`${args.aim.pos.x},${args.aim.pos.y},${args.aim.pos.z}`);
      return { status: 'ok', window: { id: 71, generation: 1, type: 'generic_9x3' }, effects: 'confirmed' };
    },
    window: async (args) => ({ status: 'ok', count: args.action === 'quickMove' ? 16 : args.count, effects: 'confirmed' }),
  };
  const scoreDistRes = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'stash', item: 'cobblestone', count: 16 },
    { mc: scoreDistMc, helpers: createHelpers(scoreDistMc), budget: { nearLimit: () => false } }
  );
  assert.equal(scoreDistRes.status, 'ok');
  assert.equal(scoredOpened[0], '2,64,0', 'Closer chest with plenty of room must beat 16m chest with 1 extra empty slot');

  // 6b. Full-stack stash (64 cobblestone into empty chest) uses quickMove.
  const qmCalls = [];
  const fullStackMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: { cobblestone: 64 }, emptySlots: 30 };
      if (what === 'containers') return { containers: [] };
      return {
        id: 72,
        type: 'generic_9x3',
        isPlayerInventory: false,
        inventoryStart: 27,
        windowGeneration: 1,
        containerSlots: [],
        playerSlots: [{ slot: 9, name: 'cobblestone', count: 64, maxStackSize: 64 }],
      };
    },
    find: async () => [{ block: 'chest', pos: { x: 1, y: 64, z: 0 }, distance: 1 }],
    use: async () => ({ status: 'ok', window: { id: 72, generation: 1, type: 'generic_9x3' }, effects: 'confirmed' }),
    window: async (args) => {
      qmCalls.push(args);
      if (args.action === 'quickMove') {
        return {
          status: 'ok',
          action: 'quickMove',
          slot: args.slot,
          changedSlots: [
            { slot: args.slot, before: { name: 'cobblestone', count: 64 }, after: null, countDelta: -64 },
            { slot: 0, before: null, after: { name: 'cobblestone', count: 64 }, countDelta: 64 },
          ],
          effects: 'confirmed',
        };
      }
      return { status: 'ok', effects: 'confirmed' };
    },
  };
  const qmRes = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'stash', item: 'cobblestone', count: 64 },
    { mc: fullStackMc, helpers: createHelpers(fullStackMc), budget: { nearLimit: () => false } }
  );
  assert.equal(qmRes.status, 'ok');
  assert.equal(qmRes.confirmed, 64);
  assert.deepEqual(qmCalls[0], { action: 'quickMove', slot: 27, windowId: 72, generation: 1 });

  // 6c. travel without segmentDist submits final target directly with 0 box observes.
  const travelDirectMoves = [];
  let travelBoxCalls = 0;
  let travelDirectPos = { x: 0, y: 64, z: 0 };
  const travelDirectMc = {
    observe: async ({ what }) => {
      if (what === 'box') travelBoxCalls++;
      return { pos: travelDirectPos };
    },
    move: async (args) => {
      travelDirectMoves.push(args);
      travelDirectPos = args.to;
      return { status: 'ok', reached: true, pos: args.to, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
    },
  };
  const travelDirectRes = await PLAYBOOK_MODULES.travel.run(
    { to: { x: 40, y: 64, z: 0 } },
    { mc: travelDirectMc, helpers: createHelpers(travelDirectMc), budget: { nearLimit: () => false } }
  );
  assert.equal(travelDirectRes.status, 'ok');
  assert.equal(travelDirectMoves.length, 1);
  assert.deepEqual(travelDirectMoves[0].to, { x: 40, y: 64, z: 0 });
  assert.equal(travelBoxCalls, 0);

  // 6d. travel follow mode skips redundant 1.6s wait when target is moving away.
  let followWaitCalls = 0;
  let playerX = 10;
  const followChaseMc = {
    observe: async () => ({ pos: { x: playerX - 8, y: 64, z: 0 } }),
    find: async () => {
      playerX += 6;
      return [{ id: 9, name: 'player', username: 'Alex', pos: { x: playerX, y: 64, z: 0 } }];
    },
    move: async () => ({ status: 'ok', reached: false, reason: 'timeout', pos: { x: playerX - 6, y: 64, z: 0 }, edits: { broken: 0, placed: 0 }, effects: 'confirmed' }),
    wait: async () => { followWaitCalls++; return { status: 'ok', effects: 'confirmed' }; },
  };
  await PLAYBOOK_MODULES.travel.run(
    { mode: 'follow', follow: true, player: 'Alex', steps: 3 },
    { mc: followChaseMc, helpers: createHelpers(followChaseMc), budget: { nearLimit: () => false } }
  );
  assert.equal(followWaitCalls, 0, 'Follow chase must not stall with fixed 1.6s wait while target is moving away');
});

test('F4 repro 4 (travel): verifies live snap.pos within range + 0.05 for params.to', async () => {
  const shortTravelMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 } }),
    move: async () => ({ status: 'ok', reached: true, edits: { broken: 0, placed: 0 }, effects: 'confirmed' }),
  };
  const shortTravelRes = await PLAYBOOK_MODULES.travel.run(
    { to: { x: 3, y: 64, z: 0 }, range: 1.5 },
    { mc: shortTravelMc, helpers: createHelpers(shortTravelMc), budget: { nearLimit: () => false } }
  );
  assert.equal(shortTravelRes.status, 'escalate');
  assert.equal(shortTravelRes.reason, 'out_of_reach');
});

test('F4 repro 5 (helpers): close-range container door retry and invStart < 54 ignores stale partnerPos', async () => {
  // 5a: close-range (<3.8m) container behind door triggers approach + door fallback on use out_of_reach, even when snap is omitted.
  let closeDoorOpened = false;
  const closeDoorRoutes = [];
  let closeUseAttempts = 0;
  const closeDoorMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0.5, y: 64, z: 0.5 }, inventory: {}, emptySlots: 30 };
      return { id: 81, type: 'generic_9x3', isPlayerInventory: false, inventoryStart: 27, windowGeneration: 1, containerSlots: [], playerSlots: [] };
    },
    move: async (args) => {
      closeDoorRoutes.push(args.route);
      if (args.route === 'safe') {
        return { status: 'blocked', dispatch: 'notSent', reached: false, reason: 'no_path', pos: { x: 0.5, y: 64, z: 0.5 }, effects: 'confirmed' };
      }
      closeDoorOpened = true;
      return { status: 'ok', reached: true, pos: { x: 2.2, y: 64, z: 0.5 }, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
    },
    use: async () => {
      closeUseAttempts++;
      if (!closeDoorOpened) {
        return { status: 'blocked', reason: 'out_of_reach', effects: 'confirmed' };
      }
      return { status: 'ok', window: { id: 81, generation: 1, type: 'generic_9x3' }, effects: 'confirmed' };
    },
    window: async () => ({ status: 'ok', effects: 'confirmed' }),
  };
  const closeDoorRes = await createHelpers(closeDoorMc).withContainerWindow(
    { x: 3, y: 64, z: 0 },
    { mc: closeDoorMc },
    async () => 'opened_ok'
  );
  assert.equal(closeDoorRes.ok, true);
  assert.equal(closeDoorRes.value, 'opened_ok');
  assert.equal(closeUseAttempts, 2);
  assert.equal(closeDoorRoutes[0], 'safe');
  assert.equal(closeDoorRoutes.includes('wilderness'), true);

  // 5b: resolveExactPartnerPos returns null when invStart < 54 even if opened.window.partnerPos is populated.
  const singlePartnerRes = await createHelpers(closeDoorMc).resolveExactPartnerPos(
    closeDoorMc,
    { x: 3, y: 64, z: 0 },
    27,
    'chest',
    { x: 3, y: 64, z: 1 },
    { window: { partnerPos: { x: 3, y: 64, z: 1 } } },
    { partnerPos: { x: 3, y: 64, z: 1 } }
  );
  assert.equal(singlePartnerRes, null);
});

test('F4 repro 6 (gather): safety reads are live after digging or settling a stance', async () => {
  const stand = { x: 0.5, y: 64, z: 0.5 };
  const ore = [{ x: 2, y: 64, z: 0 }, { x: 3, y: 64, z: 0 }];
  for (const hazard of ['lava', 'sand']) {
    const dug = [];
    const mc = {
      observe: async ({ what, positions }) => {
        if (what === 'state') return { pos: stand, inventory: { iron_pickaxe: 1, coal: dug.length } };
        if (what === 'window') return { playerSlots: [{ name: 'iron_pickaxe', slot: 36 }] };
        assert.equal(what, 'blocks');
        return knownBlocks(positions, (p) => {
          if (dug.length && coordKey(p) === '3,65,0') return hazard;
          if (ore.some((target) => coordKey(target) === coordKey(p)) && !dug.includes(coordKey(p))) return 'coal_ore';
          return 'air';
        });
      },
      find: async ({ kind }) => kind === 'blocks' ? ore.filter((p) => !dug.includes(coordKey(p))).map((pos) => ({ block: 'coal_ore', pos })) : [],
      dig: async ({ pos }) => { dug.push(coordKey(pos)); return { status: 'ok', broken: true, effects: 'confirmed' }; },
      move: async ({ work }) => workReached(work, stand),
    };
    const result = await PLAYBOOK_MODULES.gather.run(
      { item: 'coal', net_gain: 2, route: 'safe' }, { mc, helpers: createHelpers(mc), budget: { nearLimit: () => false } },
    );
    assert.deepEqual(dug, ['2,64,0'], 'New loaded hazards must block the second dig');
    assert.equal(result.reason, 'hazard_or_unreachable_cell');
  }

  for (const blocker of ['no_approach_stance', 'out_of_reach']) {
    let moves = 0, digs = 0;
    const mc = {
      observe: async ({ what, positions }) => {
        if (what === 'state') return { pos: stand, inventory: { iron_pickaxe: 1 } };
        if (what === 'window') return { playerSlots: [{ name: 'iron_pickaxe', slot: 36 }] };
        assert.equal(what, 'blocks');
        return knownBlocks(positions, (p) => {
          if (moves >= 2 && coordKey(p) === '2,65,0') return 'lava';
          return coordKey(p) === '2,64,0' ? 'coal_ore' : 'air';
        });
      },
      find: async ({ kind }) => kind === 'blocks' ? [{ pos: ore[0], block: 'coal_ore' }] : [],
      dig: async () => { digs++; return { status: 'blocked', dispatch: 'notSent', reason: blocker, effects: 'confirmed' }; },
      move: async ({ work }) => workReached(work, { ...stand, x: ++moves === 1 ? 0.5 : 1.5 }),
    };
    const result = await PLAYBOOK_MODULES.gather.run(
      { item: 'coal', net_gain: 1, route: 'safe' }, { mc, helpers: createHelpers(mc), budget: { nearLimit: () => false } },
    );
    assert.equal(moves, 2);
    assert.equal(digs, 1, 'Never retry the dig when the refreshed face is unsafe');
    assert.equal(result.reason, 'hazard_or_unreachable_cell');
  }
});

test('F4 repro 7 (transfer & helpers): partial changedSlots reconciles moved count without double-withdraw and flags unreconciled mutations', async () => {
  let activePartialChest = null;
  let bagPartialIron = 0;
  const chest2MoveCounts = [];
  const partialTransferMc = {
    observe: async ({ what }) => {
      if (what === 'state') {
        return { pos: { x: 0, y: 64, z: 0 }, inventory: bagPartialIron > 0 ? { iron_ingot: bagPartialIron } : {}, emptySlots: 30 };
      }
      if (what === 'containers') {
        return {
          containers: [
            { pos: { x: 1, y: 64, z: 0 }, containerType: 'chest', stale: false, items: [{ slot: 0, name: 'iron_ingot', count: 16 }] },
            { pos: { x: 2, y: 64, z: 0 }, containerType: 'chest', stale: false, items: [{ slot: 0, name: 'iron_ingot', count: 16 }] },
          ],
        };
      }
      return {
        id: 82,
        type: 'generic_9x3',
        isPlayerInventory: false,
        inventoryStart: 27,
        windowGeneration: 1,
        containerSlots: activePartialChest === '1,64,0'
          ? [{ slot: 0, name: 'iron_ingot', count: 16, maxStackSize: 64 }, { slot: 1, name: 'iron_ingot', count: 10, maxStackSize: 64 }]
          : [{ slot: 0, name: 'iron_ingot', count: 16, maxStackSize: 64 }],
        playerSlots: [],
      };
    },
    find: async () => [],
    move: async () => ({ status: 'ok', reached: true, pos: { x: 1, y: 64, z: 0 }, effects: 'confirmed' }),
    use: async (args) => {
      activePartialChest = `${args.aim.pos.x},${args.aim.pos.y},${args.aim.pos.z}`;
      return { status: 'ok', window: { id: 82, generation: 1, type: 'generic_9x3' }, effects: 'confirmed' };
    },
    window: async (args) => {
      if (args.action === 'move' || args.action === 'quickMove') {
        if (activePartialChest === '1,64,0') {
          bagPartialIron += 6;
          return {
            status: 'partial',
            reason: 'inventory_changed',
            effects: 'confirmed',
            changedSlots: [
              { slot: 0, before: { name: 'iron_ingot', count: 16 }, after: { name: 'iron_ingot', count: 10 }, countDelta: -6 },
              { slot: args.to ?? 62, before: null, after: { name: 'iron_ingot', count: 6 }, countDelta: 6 },
            ],
          };
        }
        chest2MoveCounts.push(args.count);
        bagPartialIron += args.count;
        return { status: 'ok', count: args.count, effects: 'confirmed' };
      }
      return { status: 'ok', effects: 'confirmed' };
    },
  };
  const partialTransferRes = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'fetch', item: 'iron_ingot', count: 16 },
    { mc: partialTransferMc, helpers: createHelpers(partialTransferMc), budget: { nearLimit: () => false } }
  );
  assert.equal(partialTransferRes.status, 'ok', JSON.stringify(partialTransferRes));
  assert.equal(partialTransferRes.confirmed, 16);
  assert.deepEqual(chest2MoveCounts, [10], 'Chest #2 must fetch only remaining 10 after chest #1 partial moved 6');

  // 7b: Destination-only evidence does not prove an item transfer.
  let destBag = 0;
  const destOnlyMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: destBag > 0 ? { coal: destBag } : {}, emptySlots: 30 };
      if (what === 'containers') return { containers: [] };
      return {
        id: 86,
        type: 'generic_9x3',
        isPlayerInventory: false,
        inventoryStart: 27,
        windowGeneration: 1,
        containerSlots: [{ slot: 0, name: 'coal', count: 10, maxStackSize: 64 }],
        playerSlots: [],
      };
    },
    find: async () => [{ block: 'chest', pos: { x: 1, y: 64, z: 0 }, distance: 1 }],
    use: async () => ({ status: 'ok', window: { id: 86, generation: 1, type: 'generic_9x3' }, effects: 'confirmed' }),
    window: async (args) => {
      if (args.action === 'move' || args.action === 'quickMove') {
        destBag += 4;
        return {
          status: 'partial',
          reason: 'inventory_changed',
          effects: 'partial',
          changedSlots: [{ slot: args.to ?? 62, before: null, after: { name: 'coal', count: 4 }, countDelta: 4 }],
        };
      }
      return { status: 'ok', effects: 'confirmed' };
    },
  };
  const destOnlyRes = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'fetch', item: 'coal', count: 10 },
    { mc: destOnlyMc, helpers: createHelpers(destOnlyMc), budget: { nearLimit: () => false } }
  );
  assert.equal(destOnlyRes.status, 'escalate');
  assert.equal(destOnlyRes.effects, 'partial');
  assert.equal(destOnlyRes.confirmed, 0);
  assert.equal(destOnlyRes.remaining, 10);

  // 7c: Known unrelated deltas are partial, not an unknown write.
  const partialUnreconciledMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: {}, emptySlots: 30 };
      if (what === 'containers') return { containers: [] };
      return {
        id: 83,
        type: 'generic_9x3',
        isPlayerInventory: false,
        inventoryStart: 27,
        windowGeneration: 1,
        containerSlots: [{ slot: 0, name: 'iron_ingot', count: 8, maxStackSize: 64 }],
        playerSlots: [],
      };
    },
    find: async () => [{ block: 'chest', pos: { x: 1, y: 64, z: 0 }, distance: 1 }],
    use: async () => ({ status: 'ok', window: { id: 83, generation: 1, type: 'generic_9x3' }, effects: 'confirmed' }),
    window: async (args) => {
      if (args.action === 'move' || args.action === 'quickMove') {
        return {
          status: 'partial',
          reason: 'inventory_changed',
          effects: 'partial',
          changedSlots: [{ slot: 99, before: { name: 'dirt', count: 1 }, after: null, countDelta: -1 }],
        };
      }
      return { status: 'ok', effects: 'confirmed' };
    },
  };
  const partialUnrecRes = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'fetch', item: 'iron_ingot', count: 8 },
    { mc: partialUnreconciledMc, helpers: createHelpers(partialUnreconciledMc), budget: { nearLimit: () => false } }
  );
  assert.equal(partialUnrecRes.status, 'escalate');
  assert.equal(partialUnrecRes.effects, 'partial');

  // 7d: helpers.acquireItemOrGear handles status:'partial' with changedSlots cleanly and avoids trusting stale chest slots.
  let acqBag = 0;
  let acqChestOpens = 0;
  const acqWinCalls = [];
  const acqPartialMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: acqBag > 0 ? { torch: acqBag } : {}, equipment: {}, emptySlots: 30 };
      if (what === 'containers') return { containers: [] };
      return {
        id: 87,
        type: 'generic_9x3',
        isPlayerInventory: false,
        inventoryStart: 27,
        windowGeneration: 1,
        containerSlots: acqChestOpens === 1
          ? [{ slot: 0, name: 'torch', count: 8, maxStackSize: 64 }, { slot: 1, name: 'torch', count: 8, maxStackSize: 64 }]
          : [{ slot: 0, name: 'torch', count: 8, maxStackSize: 64 }],
        playerSlots: [],
      };
    },
    find: async ({ kind }) => kind === 'blocks'
      ? [
          { block: 'chest', pos: { x: 1, y: 64, z: 0 }, distance: 1 },
          { block: 'chest', pos: { x: 2, y: 64, z: 0 }, distance: 2 },
        ]
      : [],
    move: async () => ({ status: 'ok', reached: true, pos: { x: 1, y: 64, z: 0 }, effects: 'confirmed' }),
    use: async () => { acqChestOpens++; return { status: 'ok', window: { id: 87, generation: 1, type: 'generic_9x3' }, effects: 'confirmed' }; },
    window: async (args) => {
      if (args.action === 'move' || args.action === 'quickMove') {
        acqWinCalls.push(args);
        if (acqChestOpens === 1) {
          acqBag += 3;
          return {
            status: 'partial',
            reason: 'inventory_changed',
            effects: 'confirmed',
            changedSlots: [
              { slot: 0, before: { name: 'torch', count: 8 }, after: { name: 'torch', count: 5 }, countDelta: -3 },
              { slot: 27, before: null, after: { name: 'torch', count: 3 }, countDelta: 3 },
            ],
          };
        }
        acqBag += args.count ?? 8;
        return { status: 'ok', count: args.count ?? 8, effects: 'confirmed' };
      }
      return { status: 'ok', effects: 'confirmed' };
    },
  };
  const acqPartialRes = await createHelpers(acqPartialMc).acquireItemOrGear(
    acqPartialMc,
    null,
    { item: 'torch', exact: true, count: 8 },
    { allowCraft: false }
  );
  assert.equal(acqPartialRes.ok, true);
  assert.equal(acqBag, 8);
  assert.equal(acqWinCalls.filter((c) => c.action === 'move' || c.action === 'quickMove').length, 2, 'Must stop after partial in chest #1 and take only 5 from chest #2');
  assert.equal(acqWinCalls[1].count, 5);
});

test('F4 repro 8 (produce): rejects uncertain below furnace and re-verifies right before loading input/fuel', async () => {
  // 8a: auto-select skips furnace with uncertain below block and escalates furnace_below_uncertain when none valid.
  let autoUncertainUses = 0;
  const autoUncertainMc = {
    observe: async ({ what, positions }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: { raw_iron: 2, coal: 1 } };
      return {
        blocks: positions.map((pos) => ({ pos, state: 'uncertain' })),
      };
    },
    find: async ({ kind }) => kind === 'blocks' ? [{ block: 'furnace', pos: { x: 1, y: 64, z: 0 }, distance: 1 }] : [],
    use: async () => { autoUncertainUses++; return { status: 'ok', effects: 'confirmed' }; },
  };
  const autoUncertainRes = await PLAYBOOK_MODULES.produce.run(
    { method: 'smelt', input: 'raw_iron', count: 2 },
    { mc: autoUncertainMc, helpers: createHelpers(autoUncertainMc), budget: { nearLimit: () => false } }
  );
  assert.equal(autoUncertainRes.status, 'escalate');
  assert.equal(autoUncertainRes.reason, 'furnace_below_uncertain');
  assert.equal(autoUncertainUses, 0);

  // 8b: explicit furnacePos with uncertain below escalates furnace_below_uncertain before mc.use.
  let uncertainUseCalls = 0;
  const uncertainBelowExplicitMc = {
    observe: async ({ what, positions }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: { raw_iron: 2, coal: 1 } };
      return {
        blocks: positions.map((pos) => ({
          pos,
          ...(pos.y === 63 ? { state: 'uncertain' } : { state: 'known', block: 'furnace' }),
        })),
      };
    },
    use: async () => { uncertainUseCalls++; return { status: 'ok', effects: 'confirmed' }; },
  };
  const uncertainExplicitRes = await PLAYBOOK_MODULES.produce.run(
    { method: 'smelt', input: 'raw_iron', count: 2, furnacePos: { x: 1, y: 64, z: 0 } },
    { mc: uncertainBelowExplicitMc, helpers: createHelpers(uncertainBelowExplicitMc), budget: { nearLimit: () => false } }
  );
  assert.equal(uncertainExplicitRes.status, 'escalate');
  assert.equal(uncertainExplicitRes.reason, 'furnace_below_uncertain');
  assert.equal(uncertainUseCalls, 0);

  // 8c: Furnace starts clean (stone below), then hopper placed below right after opening window BEFORE moving input/fuel.
  let furnaceWinOpened = false;
  const lateHopperMoves = [];
  const lateHopperMc = {
    observe: async ({ what, positions }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: { raw_iron: 2, coal: 1 } };
      if (what === 'blocks') {
        return {
          blocks: positions.map((pos) => ({
            pos,
            state: 'known',
            block: pos.y === 63 ? (furnaceWinOpened ? 'hopper' : 'stone') : 'furnace',
          })),
        };
      }
      return {
        id: 84,
        type: 'furnace',
        isPlayerInventory: false,
        inventoryStart: 3,
        windowGeneration: 1,
        properties: { 0: 0 },
        containerSlots: [],
        playerSlots: [
          { slot: 9, name: 'raw_iron', count: 2 },
          { slot: 10, name: 'coal', count: 1 },
        ],
      };
    },
    use: async () => {
      furnaceWinOpened = true;
      return { status: 'ok', window: { id: 84, generation: 1, type: 'furnace' }, effects: 'confirmed' };
    },
    window: async (args) => {
      if (args.action === 'move' || args.action === 'quickMove') lateHopperMoves.push(args);
      return { status: 'ok', effects: 'confirmed' };
    },
  };
  const lateHopperRes = await PLAYBOOK_MODULES.produce.run(
    { method: 'smelt', input: 'raw_iron', count: 2, furnacePos: { x: 1, y: 64, z: 0 }, pollMs: 1 },
    { mc: lateHopperMc, helpers: createHelpers(lateHopperMc), budget: { nearLimit: () => false } }
  );
  assert.equal(lateHopperRes.status, 'escalate');
  assert.equal(lateHopperRes.reason, 'hopper_attached_furnace');
  assert.deepEqual(lateHopperMoves, [], 'Must abort before moving input/fuel when hopper appears under furnace');
});

test('F4 repro 9 (sustain & helpers): excludes current deficit from buildGearExtraPulls and advances minBestRank on primary pull', async () => {
  const pulledItems = [];
  const dupGearInv = {};
  const dupGearEq = {};
  const dupChestSlots = [
    { slot: 0, name: 'iron_helmet', count: 1, maxStackSize: 1 },
    { slot: 1, name: 'leather_helmet', count: 1, maxStackSize: 1 },
    { slot: 2, name: 'iron_sword', count: 1, maxStackSize: 1 },
    { slot: 3, name: 'stone_sword', count: 1, maxStackSize: 1 },
    { slot: 4, name: 'shield', count: 1, maxStackSize: 1 },
    { slot: 5, name: 'shield', count: 1, maxStackSize: 1 },
  ];
  const dupGearMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, health: 20, food: 20, inventory: { ...dupGearInv }, equipment: { ...dupGearEq }, emptySlots: 30 };
      if (what === 'containers') {
        return {
          containers: [{
            pos: { x: 1, y: 64, z: 0 },
            containerType: 'chest',
            stale: false,
            items: dupChestSlots.map((s) => ({ ...s })),
          }],
        };
      }
      return {
        id: 85,
        type: 'generic_9x3',
        isPlayerInventory: false,
        inventoryStart: 27,
        windowGeneration: 1,
        containerSlots: dupChestSlots.map((s) => ({ ...s })),
        playerSlots: [],
      };
    },
    find: async () => [],
    use: async () => ({ status: 'ok', window: { id: 85, generation: 1, type: 'generic_9x3' }, effects: 'confirmed' }),
    window: async (args) => {
      if (args.action === 'quickMove') {
        const idx = dupChestSlots.findIndex((s) => s.slot === args.slot);
        if (idx >= 0) {
          const [taken] = dupChestSlots.splice(idx, 1);
          pulledItems.push(taken.name);
          dupGearInv[taken.name] = (dupGearInv[taken.name] ?? 0) + 1;
          return { status: 'ok', count: 1, effects: 'confirmed' };
        }
      }
      return { status: 'ok', effects: 'confirmed' };
    },
    equip: async ({ item, destination }) => {
      dupGearEq[destination === 'off-hand' ? 'offhand' : destination] = item;
      return { status: 'ok', equipped: true, effects: 'confirmed' };
    },
  };
  const dupGearRes = await PLAYBOOK_MODULES.sustain.run(
    { needs: ['gear'], maxCrafts: 0 },
    { mc: dupGearMc, helpers: createHelpers(dupGearMc), budget: { nearLimit: () => false } }
  );
  assert.equal(dupGearRes.status, 'ok');
  assert.deepEqual(
    pulledItems.sort(),
    ['iron_helmet', 'iron_sword', 'shield'],
    `Must not pull lower-tier duplicate helmet/sword or 2nd shield: ${JSON.stringify(pulledItems)}`
  );
});

test('gather discovers a distant second face without rescanning the depleted vein', async () => {
  const ore = [{ x: 2, y: 64, z: 0 }, { x: 18, y: 64, z: 18 }];
  const dug = [], queries = [];
  let pos = { x: 0.5, y: 64, z: 0.5 };
  const mc = {
    observe: async ({ what, positions }) => {
      if (what === 'window') return { playerSlots: [{ name: 'iron_pickaxe', slot: 36 }] };
      if (what === 'state') return { pos, inventory: { iron_pickaxe: 1, coal: dug.length } };
      assert.equal(what, 'blocks');
      return knownBlocks(positions, (p) => ore.some((v) => coordKey(p) === coordKey(v)) ? 'coal_ore' : 'air');
    },
    find: async ({ kind, origin, radius, exposedOnly }) => {
      if (kind !== 'blocks') return [];
      queries.push({ origin, radius, exposedOnly });
      return [{ pos: ore[dug.length], block: 'coal_ore' }];
    },
    move: async ({ work }) => {
      const target = work.targets[0];
      pos = { x: target.x - 1.5, y: target.y, z: target.z + 0.5 };
      return workReached(work, pos);
    },
    dig: async ({ pos }) => { dug.push(pos); return { status: 'ok', broken: true, effects: 'confirmed' }; },
  };
  const res = await PLAYBOOK_MODULES.gather.run(
    { item: 'coal', net_gain: 2, radius: 32, maxRetries: 1 },
    { mc, helpers: createHelpers(mc), budget: { nearLimit: () => false } },
  );
  assert.equal(res.status, 'ok', JSON.stringify(res));
  assert.equal(res.confirmed, 2);
  assert.deepEqual(dug, ore);
  assert.deepEqual(queries, Array(2).fill({ origin: undefined, radius: 32, exposedOnly: 'open_face' }));
});

test('R3F-D repro 1 (helpers & gather MF-5): helper edge policy and live safety after a work move', async () => {
  // 1a. isSafeToBreak keeps edge tolerance by default, fails closed on out-of-bounds with requireKnownNeighbors:true, and always rejects uncertain/unloaded inside bounds.
  const edgeBox = {
    min: { x: 0, y: 63, z: 0 },
    max: { x: 2, y: 65, z: 2 },
    size: { x: 3, y: 3, z: 3 },
    palette: ['stone', 'air', 'uncertain', 'unloaded'],
    rle: [
      [0, 9],
      [0, 9],
      [1, 9],
    ],
    complete: true,
  };
  const edgeGrid = decodeBox(edgeBox);
  assert.equal(isSafeToBreak(edgeGrid, 0, 64, 1), true);
  assert.equal(isSafeToBreak(edgeGrid, 0, 64, 1, { requireKnownNeighbors: true }), false);
  edgeGrid.set(1, 65, 1, 'uncertain');
  assert.equal(isSafeToBreak(edgeGrid, 1, 64, 1), false);
  assert.equal(isSafeToBreak(edgeGrid, 1, 64, 1, { requireKnownNeighbors: true }), false);
  edgeGrid.set(1, 65, 1, 'unloaded');
  assert.equal(isSafeToBreak(edgeGrid, 1, 64, 1), false);

  // No cached box may substitute for a missing target/overhead read or a newly unsafe face.
  for (const context of ['missing_overhead', 'failed_probe', 'lava_after_sidestep', 'clear']) {
    const underfoot = context === 'lava_after_sidestep';
    const ore = { x: underfoot ? 0 : 2, y: underfoot ? 63 : 64, z: 0 };
    let pos = { x: 0.5, y: 64, z: 0.5 }, sidestep = false;
    const digs = [];
    const mc = {
      observe: async ({ what, positions }) => {
        if (what === 'window') return { playerSlots: [{ name: 'iron_pickaxe', slot: 36 }] };
        if (what === 'state') return { pos, inventory: { iron_pickaxe: 1, coal: digs.length } };
        assert.equal(what, 'blocks');
        if (context === 'failed_probe') throw new Error('blocks observation failed');
        const observed = context === 'missing_overhead' ? positions.filter((p) => coordKey(p) !== '2,65,0') : positions;
        return knownBlocks(observed, (p) => {
          if (sidestep && coordKey(p) === '0,62,0') return 'lava';
          return coordKey(p) === coordKey(ore) ? 'coal_ore' : 'air';
        });
      },
      find: async ({ kind }) => kind === 'blocks' ? [{ pos: ore, block: 'coal_ore' }] : [],
      move: async ({ work, awayFrom }) => {
        if (work) return workReached(work, pos);
        assert.ok(awayFrom);
        sidestep = true;
        pos = { ...pos, x: 1.5 };
        return { status: 'ok', reached: true, pos, effects: 'confirmed' };
      },
      dig: async (args) => { digs.push(args); return { status: 'ok', broken: true, effects: 'confirmed' }; },
    };
    const res = await PLAYBOOK_MODULES.gather.run(
      { item: 'coal', net_gain: 1, route: 'safe' }, { mc, helpers: createHelpers(mc), budget: { nearLimit: () => false } },
    );
    assert.equal(sidestep, underfoot);
    if (context === 'clear') {
      assert.equal(res.status, 'ok');
      assert.equal(digs[0].autoApproach, false);
    } else {
      assert.deepEqual(digs, []);
      assert.equal(res.reason, 'hazard_or_unreachable_cell');
    }
  }
});

test('R3F-D repro 2 (produce MF-6): requires positive known non-hopper below-furnace evidence in auto, explicit, and verifyBelowSafe', async () => {
  // 2a. Auto-select with empty blocks: [] or failed blocks observe must escalate furnace_below_uncertain without mc.use.
  for (const mode of ['empty', 'throw']) {
    let uses = 0;
    const mc = {
      observe: async ({ what }) => {
        if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: { raw_iron: 2, coal: 1 } };
        if (mode === 'throw') throw new Error('obs_fail');
        return { blocks: [] };
      },
      find: async ({ kind }) => kind === 'blocks' ? [{ block: 'furnace', pos: { x: 1, y: 64, z: 0 }, distance: 1 }] : [],
      use: async () => { uses++; return { status: 'ok', effects: 'confirmed' }; },
      window: async () => ({ status: 'ok', effects: 'confirmed' }),
    };
    const res = await PLAYBOOK_MODULES.produce.run(
      { method: 'smelt', input: 'raw_iron', count: 2 },
      { mc, helpers: createHelpers(mc), budget: { nearLimit: () => false } }
    );
    assert.equal(res.status, 'escalate');
    assert.equal(res.reason, 'furnace_below_uncertain', `auto-select ${mode}`);
    assert.equal(uses, 0);
  }

  // 2b. Explicit furnacePos missing below row (only returns furnace row) must escalate furnace_below_uncertain without mc.use.
  let expUses = 0;
  const expMissingBelowMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: { raw_iron: 2, coal: 1 } };
      return { blocks: [{ pos: { x: 1, y: 64, z: 0 }, state: 'known', block: 'furnace' }] };
    },
    use: async () => { expUses++; return { status: 'ok', effects: 'confirmed' }; },
    window: async () => ({ status: 'ok', effects: 'confirmed' }),
  };
  const expRes = await PLAYBOOK_MODULES.produce.run(
    { method: 'smelt', input: 'raw_iron', count: 2, furnacePos: { x: 1, y: 64, z: 0 } },
    { mc: expMissingBelowMc, helpers: createHelpers(expMissingBelowMc), budget: { nearLimit: () => false } }
  );
  assert.equal(expRes.status, 'escalate');
  assert.equal(expRes.reason, 'furnace_below_uncertain');
  assert.equal(expUses, 0);

  // 2c. verifyBelowSafe right before loading input/fuel must fail closed on empty/failed blocks observation without moving items.
  let winOpened = false;
  const lateMoves = [];
  const lateMissingBelowMc = {
    observe: async ({ what, positions }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: { raw_iron: 2, coal: 1 } };
      if (what === 'blocks') {
        if (winOpened) return { blocks: [] };
        return { blocks: positions.map((p) => ({ pos: p, state: 'known', block: p.y === 63 ? 'stone' : 'furnace' })) };
      }
      return {
        id: 91,
        type: 'furnace',
        isPlayerInventory: false,
        inventoryStart: 3,
        windowGeneration: 1,
        properties: { 0: 0 },
        containerSlots: [],
        playerSlots: [{ slot: 9, name: 'raw_iron', count: 2 }, { slot: 10, name: 'coal', count: 1 }],
      };
    },
    use: async () => { winOpened = true; return { status: 'ok', window: { id: 91, generation: 1, type: 'furnace' }, effects: 'confirmed' }; },
    window: async (args) => {
      if (args.action === 'move' || args.action === 'quickMove') lateMoves.push(args);
      return { status: 'ok', effects: 'confirmed' };
    },
  };
  const lateRes = await PLAYBOOK_MODULES.produce.run(
    { method: 'smelt', input: 'raw_iron', count: 2, furnacePos: { x: 1, y: 64, z: 0 }, pollMs: 1 },
    { mc: lateMissingBelowMc, helpers: createHelpers(lateMissingBelowMc), budget: { nearLimit: () => false } }
  );
  assert.equal(lateRes.status, 'escalate');
  assert.equal(lateRes.reason, 'furnace_below_uncertain');
  assert.deepEqual(lateMoves, []);
});

test('R3F-D repro 3 (helpers & transfer MF-7): directional and item-variant partial changedSlots reconciliation', async () => {
  const h = createHelpers(null);
  // 3a. Legacy 4-arg call stays intact.
  assert.equal(
    h.extractWindowMovedCount(
      { status: 'partial', changedSlots: [{ slot: 0, before: { name: 'iron_ingot', count: 16 }, after: { name: 'iron_ingot', count: 10 } }] },
      0,
      0,
      27
    ),
    6
  );

  // 3b. Cursor recovery shuffling 6 iron_ingot from player slot 36 -> player slot 37 (no container gain) returns 0!
  assert.equal(
    h.extractWindowMovedCount(
      {
        status: 'partial',
        changedSlots: [
          { slot: 36, before: { name: 'iron_ingot', count: 6 }, after: null },
          { slot: 37, before: null, after: { name: 'iron_ingot', count: 6 } },
        ],
      },
      36,
      0,
      0,
      { invStart: 27, direction: 'to_container', itemName: 'iron_ingot' }
    ),
    0
  );

  // 3c. Item variant mismatch (birch_planks vs oak_planks) returns 0.
  assert.equal(
    h.extractWindowMovedCount(
      {
        status: 'partial',
        changedSlots: [
          { slot: 27, before: { name: 'birch_planks', count: 6 }, after: null },
          { slot: 0, before: null, after: { name: 'birch_planks', count: 6 } },
        ],
      },
      27,
      0,
      0,
      { invStart: 27, direction: 'to_container', itemName: 'oak_planks' }
    ),
    0
  );

  // 3d. Split recovery: 6 leaves player slot 36, 2 goes back to player slot 37, 4 reaches chest slot 0 -> returns 4!
  assert.equal(
    h.extractWindowMovedCount(
      {
        status: 'partial',
        changedSlots: [
          { slot: 36, before: { name: 'iron_ingot', count: 6 }, after: null },
          { slot: 37, before: null, after: { name: 'iron_ingot', count: 2 } },
          { slot: 0, before: null, after: { name: 'iron_ingot', count: 4 } },
        ],
      },
      36,
      0,
      0,
      { invStart: 27, direction: 'to_container', itemName: 'iron_ingot' }
    ),
    4
  );

  // 3e. transfer.run(stash) does not credit a known cursor recovery shuffle (36 -> 37).
  const shuffleStashMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: { iron_ingot: 6 }, emptySlots: 30 };
      if (what === 'containers') return { containers: [] };
      return {
        id: 92,
        type: 'generic_9x3',
        isPlayerInventory: false,
        inventoryStart: 27,
        windowGeneration: 1,
        containerSlots: [],
        playerSlots: [{ slot: 18, name: 'iron_ingot', count: 6, maxStackSize: 64 }],
      };
    },
    find: async () => [{ block: 'chest', pos: { x: 1, y: 64, z: 0 }, distance: 1 }],
    use: async () => ({ status: 'ok', window: { id: 92, generation: 1, type: 'generic_9x3' }, effects: 'confirmed' }),
    window: async (args) => {
      if (args.action === 'quickMove') {
        return {
          status: 'partial',
          reason: 'cursor_recovered',
          effects: 'partial',
          changedSlots: [
            { slot: 36, before: { name: 'iron_ingot', count: 6 }, after: null, countDelta: -6 },
            { slot: 37, before: null, after: { name: 'iron_ingot', count: 6 }, countDelta: 6 },
          ],
        };
      }
      return { status: 'ok', effects: 'confirmed' };
    },
  };
  const shuffleStashRes = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'stash', item: 'iron_ingot', count: 6 },
    { mc: shuffleStashMc, helpers: createHelpers(shuffleStashMc), budget: { nearLimit: () => false } }
  );
  assert.equal(shuffleStashRes.status, 'escalate');
  assert.equal(shuffleStashRes.effects, 'partial');
  assert.equal(shuffleStashRes.confirmed, 0);

  // 3f. acquireItemOrGear rejects partial chest withdraw when target gained wrong item variant.
  const wrongItemAcqMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: {}, equipment: {}, emptySlots: 30 };
      if (what === 'containers') return { containers: [] };
      return {
        id: 93,
        type: 'generic_9x3',
        isPlayerInventory: false,
        inventoryStart: 27,
        windowGeneration: 1,
        containerSlots: [{ slot: 0, name: 'torch', count: 8, maxStackSize: 64 }],
        playerSlots: [],
      };
    },
    find: async () => [{ block: 'chest', pos: { x: 1, y: 64, z: 0 }, distance: 1 }],
    use: async () => ({ status: 'ok', window: { id: 93, generation: 1, type: 'generic_9x3' }, effects: 'confirmed' }),
    window: async (args) => {
      if (args.action === 'quickMove' || args.action === 'move') {
        return {
          status: 'partial',
          reason: 'inventory_changed',
          effects: 'partial',
          changedSlots: [
            { slot: 0, before: { name: 'torch', count: 8 }, after: { name: 'torch', count: 4 }, countDelta: -4 },
            { slot: 27, before: null, after: { name: 'oak_planks', count: 4 }, countDelta: 4 },
          ],
        };
      }
      return { status: 'ok', effects: 'confirmed' };
    },
  };
  const wrongItemAcqRes = await createHelpers(wrongItemAcqMc).acquireItemOrGear(
    wrongItemAcqMc,
    null,
    { item: 'torch', exact: true, count: 4 },
    { allowCraft: false }
  );
  assert.equal(wrongItemAcqRes.ok, false);
  assert.equal(wrongItemAcqRes.reason, 'window_move_unreconciled');
  assert.equal(wrongItemAcqRes.effects, 'partial');
});

test('R3F-D repro 4 (travel & helpers SF-3): returnTo range check, far-door retry, and resolveExactPartnerPos requires invStart>=54', async () => {
  // 4a. travel returnTo must verify final snap.pos within range + 0.05.
  const shortReturnMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 } }),
    move: async () => ({ status: 'ok', reached: true, edits: { broken: 0, placed: 0 }, effects: 'confirmed' }),
  };
  const shortReturnRes = await PLAYBOOK_MODULES.travel.run(
    { returnTo: { x: 3, y: 64, z: 0 }, range: 1.5 },
    { mc: shortReturnMc, helpers: createHelpers(shortReturnMc), budget: { nearLimit: () => false } }
  );
  assert.equal(shortReturnRes.status, 'escalate');
  assert.equal(shortReturnRes.reason, 'out_of_reach');

  // 4b. withContainerWindow still runs one close-range door retry after a far initial approach stops short behind a closed door.
  let farDoorOpened = false;
  let farDoorPos = { x: 0, y: 64, z: 0 };
  let farDoorUseAttempts = 0;
  let farDoorMoveCalls = 0;
  const farDoorRoutes = [];
  const farDoorMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { ...farDoorPos }, inventory: {}, emptySlots: 30 };
      return { id: 94, type: 'generic_9x3', isPlayerInventory: false, inventoryStart: 27, windowGeneration: 1, containerSlots: [], playerSlots: [] };
    },
    move: async (args) => {
      farDoorMoveCalls++;
      farDoorRoutes.push(args.route);
      if (farDoorMoveCalls === 1) {
        // Initial far approach reaches just outside closed door (still out_of_reach for mc.use).
        farDoorPos = { x: 7.5, y: 64, z: 0 };
        return { status: 'ok', reached: true, pos: { ...farDoorPos }, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
      }
      if (args.route === 'safe') {
        return { status: 'blocked', dispatch: 'notSent', reached: false, reason: 'no_path', pos: { ...farDoorPos }, effects: 'confirmed' };
      }
      farDoorOpened = true;
      farDoorPos = { x: 9.2, y: 64, z: 0 };
      return { status: 'ok', reached: true, pos: { ...farDoorPos }, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
    },
    use: async () => {
      farDoorUseAttempts++;
      if (!farDoorOpened) return { status: 'blocked', reason: 'out_of_reach', effects: 'confirmed' };
      return { status: 'ok', window: { id: 94, generation: 1, type: 'generic_9x3' }, effects: 'confirmed' };
    },
    window: async () => ({ status: 'ok', effects: 'confirmed' }),
  };
  const farDoorRes = await createHelpers(farDoorMc).withContainerWindow(
    { x: 10, y: 64, z: 0 },
    { mc: farDoorMc },
    async () => 'far_door_ok'
  );
  assert.equal(farDoorRes.ok, true);
  assert.equal(farDoorRes.value, 'far_door_ok');
  assert.equal(farDoorUseAttempts, 2);
  assert.equal(farDoorRoutes.includes('wilderness'), true);

  // 4c. resolveExactPartnerPos returns null unless invStart >= 54 (even if invStart is null/undefined/0 and knownPartner/containers exist).
  let contObserveCalls = 0;
  const unverifiedPartnerMc = {
    observe: async ({ what }) => {
      if (what === 'containers') {
        contObserveCalls++;
        return { containers: [{ pos: { x: 3, y: 64, z: 0 }, partnerPos: { x: 4, y: 64, z: 0 } }] };
      }
      return {};
    },
  };
  const hUnverified = createHelpers(unverifiedPartnerMc);
  for (const badInvStart of [null, undefined, 0, 27]) {
    const p = await hUnverified.resolveExactPartnerPos(
      unverifiedPartnerMc,
      { x: 3, y: 64, z: 0 },
      badInvStart,
      'chest',
      { x: 4, y: 64, z: 0 },
      { window: { partnerPos: { x: 4, y: 64, z: 0 } } },
      { partnerPos: { x: 4, y: 64, z: 0 } }
    );
    assert.equal(p, null, `invStart=${badInvStart} must not trust partnerPos`);
  }
  assert.equal(contObserveCalls, 0);
  // At invStart:54, missing live window/opened partnerPos must fail closed (null) without falling back to containers/knownPartner.
  const unverifiedAt54 = await hUnverified.resolveExactPartnerPos(
    unverifiedPartnerMc,
    { x: 3, y: 64, z: 0 },
    54,
    'chest',
    { x: 4, y: 64, z: 0 },
    {},
    {}
  );
  assert.equal(unverifiedAt54, null);
  assert.equal(contObserveCalls, 0);
  const verifiedPartner = await hUnverified.resolveExactPartnerPos(
    unverifiedPartnerMc,
    { x: 3, y: 64, z: 0 },
    54,
    'chest',
    null,
    { window: { partnerPos: { x: 4, y: 64, z: 0 } } },
    {}
  );
  assert.deepEqual(verifiedPartner, { x: 4, y: 64, z: 0 });
  assert.equal(contObserveCalls, 0);
});

test('gather rechecks lava and standing support after a dry reflex', async () => {
  for (const hazard of ['lava', 'underfoot']) {
    const ore = { x: 2, y: hazard === 'lava' ? 64 : 63, z: 0 };
    let pos = { x: 0.5, y: 64, z: 0.5 }, digs = 0, sidesteps = 0;
    const mc = {
      observe: async ({ what, positions }) => {
        if (what === 'window') return { playerSlots: [{ name: 'iron_pickaxe', slot: 36 }] };
        if (what === 'state') return { pos, inventory: { iron_pickaxe: 1 } };
        assert.equal(what, 'blocks');
        return knownBlocks(positions, (p) => {
          if (hazard === 'lava' && digs && coordKey(p) === '2,65,0') return 'lava';
          return coordKey(p) === coordKey(ore) ? 'coal_ore' : 'air';
        });
      },
      find: async ({ kind }) => kind === 'blocks' ? [{ pos: ore, block: 'coal_ore' }] : [],
      dig: async () => {
        digs++;
        if (hazard === 'underfoot') pos = { ...pos, x: 2.5 };
        return { status: 'blocked', reason: 'paused_by_reflex', dispatch: 'notSent', effects: 'confirmed' };
      },
      move: async ({ work, awayFrom }) => {
        if (work) return workReached(work, pos);
        assert.ok(awayFrom);
        sidesteps++;
        return { status: 'blocked', reached: false, pos, reason: 'no_stance', dispatch: 'notSent', effects: 'confirmed' };
      },
    };
    const res = await PLAYBOOK_MODULES.gather.run(
      { item: 'coal', net_gain: 1, route: 'safe' }, { mc, helpers: createHelpers(mc), budget: { nearLimit: () => false } },
    );
    assert.equal(digs, 1);
    assert.equal(sidesteps, Number(hazard === 'underfoot'));
    assert.equal(res.reason, hazard === 'lava' ? 'hazard_or_unreachable_cell' : 'no_stance');
    assert.equal(res.status, 'escalate');
  }
});

test('R4F-D repro 2 (helpers & transfer): variant-aware item matching rejects damage/variant/nbt/enchants mismatches and empty source slots', async () => {
  const h = createHelpers(null);

  // 2a. extractWindowMovedCount must NOT credit damage:0 -> damage:120 swap (with or without explicit sourceItem).
  const dmgSwapRes = {
    status: 'partial',
    changedSlots: [
      { slot: 0, before: { name: 'iron_pickaxe', count: 1, damage: 0 }, after: null },
      { slot: 27, before: null, after: { name: 'iron_pickaxe', count: 1, damage: 120 } },
    ],
  };
  assert.equal(
    h.extractWindowMovedCount(dmgSwapRes, 0, 0, 27, {
      invStart: 27,
      direction: 'to_player',
      itemName: 'iron_pickaxe',
      sourceItem: { name: 'iron_pickaxe', count: 1, damage: 0 },
    }),
    0
  );
  assert.equal(
    h.extractWindowMovedCount(dmgSwapRes, 0, 0, 27, {
      invStart: 27,
      direction: 'to_player',
      itemName: 'iron_pickaxe',
    }),
    0
  );

  // Source slot empty (before: null) with wrong-damage tool in after must return 0 even with fb=1.
  assert.equal(
    h.extractWindowMovedCount(
      {
        status: 'ok',
        changedSlots: [
          { slot: 0, before: null, after: { name: 'iron_pickaxe', count: 1, damage: 120 } },
        ],
      },
      0,
      1,
      27,
      { invStart: 27, direction: 'to_player', itemName: 'iron_pickaxe', sourceItem: { name: 'iron_pickaxe', count: 1, damage: 0 } }
    ),
    0
  );

  // Non-directional fallback also rejects empty before:null and damage mismatch.
  assert.equal(
    h.extractWindowMovedCount(
      {
        status: 'ok',
        changedSlots: [
          { slot: 0, before: null, after: { name: 'iron_pickaxe', count: 1, damage: 120 } },
        ],
      },
      0,
      1,
      27
    ),
    0
  );

  // variantKey, metadata, nbt, and enchants mismatches return 0; matching damaged item returns 1.
  for (const [srcExtra, dstExtra] of [
    [{ variantKey: 'iron_pickaxe#a' }, { variantKey: 'iron_pickaxe#b' }],
    [{ metadata: 0 }, { metadata: 2 }],
    [{ nbt: { RepairCost: 1 } }, { nbt: { RepairCost: 3 } }],
    [{ enchants: [{ name: 'efficiency', lvl: 1 }] }, { enchants: [{ name: 'efficiency', lvl: 2 }] }],
    [{ durability: 250 }, { durability: 130 }],
  ]) {
    assert.equal(
      h.extractWindowMovedCount(
        {
          status: 'partial',
          changedSlots: [
            { slot: 0, before: { name: 'iron_pickaxe', count: 1, ...srcExtra }, after: null },
            { slot: 27, before: null, after: { name: 'iron_pickaxe', count: 1, ...dstExtra } },
          ],
        },
        0,
        0,
        27,
        { invStart: 27, direction: 'to_player', itemName: 'iron_pickaxe', sourceItem: { name: 'iron_pickaxe', count: 1, ...srcExtra } }
      ),
      0
    );
  }
  assert.equal(
    h.extractWindowMovedCount(
      {
        status: 'partial',
        changedSlots: [
          { slot: 0, before: { name: 'iron_pickaxe', count: 1, damage: 120 }, after: null },
          { slot: 27, before: null, after: { name: 'iron_pickaxe', count: 1, damage: 120 } },
        ],
      },
      0,
      0,
      27,
      { invStart: 27, direction: 'to_player', itemName: 'iron_pickaxe', sourceItem: { name: 'iron_pickaxe', count: 1, damage: 120 } }
    ),
    1
  );

  // 2b. acquireItemOrGear withdrawFromSlot rejects damage:0 -> damage:120 mismatch with no verified debit.
  const acqDmgMismatchMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: {}, equipment: {}, emptySlots: 30 };
      if (what === 'containers') return { containers: [] };
      return {
        id: 95,
        type: 'generic_9x3',
        isPlayerInventory: false,
        inventoryStart: 27,
        windowGeneration: 1,
        containerSlots: [{ slot: 0, name: 'iron_pickaxe', count: 1, damage: 0, maxStackSize: 1 }],
        playerSlots: [],
      };
    },
    find: async () => [{ block: 'chest', pos: { x: 1, y: 64, z: 0 }, distance: 1 }],
    use: async () => ({ status: 'ok', window: { id: 95, generation: 1, type: 'generic_9x3' }, effects: 'confirmed' }),
    window: async (args) => {
      if (args.action === 'quickMove' || args.action === 'move') {
        return {
          status: 'partial',
          reason: 'inventory_changed',
          effects: 'partial',
          changedSlots: [
            { slot: 0, before: { name: 'iron_pickaxe', count: 1, damage: 0 }, after: null },
            { slot: 27, before: null, after: { name: 'iron_pickaxe', count: 1, damage: 120 } },
          ],
        };
      }
      return { status: 'ok', effects: 'confirmed' };
    },
  };
  const acqDmgRes = await createHelpers(acqDmgMismatchMc).acquireItemOrGear(
    acqDmgMismatchMc,
    null,
    { item: 'iron_pickaxe', exact: true, count: 1 },
    { allowCraft: false }
  );
  assert.equal(acqDmgRes.ok, false);
  assert.equal(acqDmgRes.reason, 'window_move_unreconciled');
  assert.equal(acqDmgRes.effects, 'partial');

  // 2c. transfer.run rejects damage:0 -> damage:120 mismatch without crediting transferred count.
  const transferDmgMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: {}, emptySlots: 30 };
      if (what === 'containers') return { containers: [] };
      return {
        id: 96,
        type: 'generic_9x3',
        isPlayerInventory: false,
        inventoryStart: 27,
        windowGeneration: 1,
        containerSlots: [{ slot: 0, name: 'iron_pickaxe', count: 1, damage: 0, maxStackSize: 1 }],
        playerSlots: [],
      };
    },
    find: async () => [{ block: 'chest', pos: { x: 1, y: 64, z: 0 }, distance: 1 }],
    use: async () => ({ status: 'ok', window: { id: 96, generation: 1, type: 'generic_9x3' }, effects: 'confirmed' }),
    window: async (args) => {
      if (args.action === 'quickMove' || args.action === 'move') {
        return {
          status: 'ok',
          changedSlots: [
            { slot: 0, before: { name: 'iron_pickaxe', count: 1, damage: 0 }, after: { name: 'iron_pickaxe', count: 1, damage: 120 } },
            { slot: 27, before: null, after: { name: 'iron_pickaxe', count: 1, damage: 120 } },
          ],
          effects: 'confirmed',
        };
      }
      return { status: 'ok', effects: 'confirmed' };
    },
  };
  const transferDmgRes = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'fetch', item: 'iron_pickaxe', count: 1 },
    { mc: transferDmgMc, helpers: createHelpers(transferDmgMc), budget: { nearLimit: () => false } }
  );
  assert.equal(transferDmgRes.status, 'escalate');
  assert.equal(transferDmgRes.reason, 'window_move_unreconciled');
  assert.equal(transferDmgRes.effects, 'confirmed');
  assert.equal(transferDmgRes.confirmed, 0);
});

test('R4F-D repro 3 (helpers & transfer): invStart:54 missing live window.partnerPos fails closed without trusting containers memory', async () => {
  // 3a. resolveExactPartnerPos returns null at invStart:54 when live window/opened partnerPos is absent, even if containers memory has partnerPos.
  let obsContCalls = 0;
  const staleMemMc = {
    observe: async ({ what }) => {
      if (what === 'containers') {
        obsContCalls++;
        return { containers: [{ pos: { x: 3, y: 64, z: 0 }, partnerPos: { x: 4, y: 64, z: 0 } }] };
      }
      return {};
    },
  };
  const hStale = createHelpers(staleMemMc);
  assert.equal(
    await hStale.resolveExactPartnerPos(
      staleMemMc,
      { x: 3, y: 64, z: 0 },
      54,
      'chest',
      { x: 4, y: 64, z: 0 },
      { window: { id: 97, generation: 1 } },
      { id: 97, inventoryStart: 54 }
    ),
    null
  );
  assert.equal(obsContCalls, 0);

  // 3b. transfer.run with invStart:54 missing live partnerPos fails closed on partner dedup (never skips (4,64,0) from stale containers memory) and escalates cleanly when empty.
  const visitedChests = [];
  const failClosedTransferMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 2, y: 64, z: 0 }, inventory: {}, emptySlots: 30 };
      if (what === 'containers') {
        return {
          containers: [{
            pos: { x: 3, y: 64, z: 0 },
            partnerPos: { x: 4, y: 64, z: 0 },
            containerType: 'chest',
            stale: true,
            items: [],
          }],
        };
      }
      return {
        id: 98,
        type: 'generic_9x6',
        isPlayerInventory: false,
        inventoryStart: 54,
        windowGeneration: 1,
        containerSlots: [],
        playerSlots: [],
      };
    },
    find: async ({ kind }) => kind === 'blocks'
      ? [
          { block: 'chest', pos: { x: 3, y: 64, z: 0 }, distance: 1 },
          { block: 'chest', pos: { x: 4, y: 64, z: 0 }, distance: 2 },
        ]
      : [],
    move: async () => ({ status: 'ok', reached: true, pos: { x: 2, y: 64, z: 0 }, effects: 'confirmed' }),
    use: async (args) => {
      visitedChests.push(`${args.aim.pos.x},${args.aim.pos.y},${args.aim.pos.z}`);
      return { status: 'ok', window: { id: 98, generation: 1 }, effects: 'confirmed' };
    },
    window: async () => ({ status: 'ok', effects: 'confirmed' }),
  };
  const failClosedRes = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'fetch', item: 'iron_ingot', count: 4 },
    { mc: failClosedTransferMc, helpers: createHelpers(failClosedTransferMc), budget: { nearLimit: () => false } }
  );
  assert.equal(failClosedRes.status, 'escalate');
  assert.equal(failClosedRes.confirmed, 0);
  assert.equal(failClosedRes.remaining, 4);
  assert.deepEqual(visitedChests, ['3,64,0', '4,64,0']);
});

test('gather checkpoints after a reflex without a fresh pose and never digs after an unverified sidestep', async () => {
  for (const state of ['throws', 'missing', 'not_finite', 'bad_sidestep']) {
    const sidestep = state === 'bad_sidestep';
    const stand = { x: sidestep ? 2.5 : 0.5, y: 64, z: 0.5 };
    const ore = { x: 2, y: 63, z: 0 };
    let digs = 0, sidesteps = 0, refreshes = 0;
    const mc = {
      observe: async ({ what, positions }) => {
        if (what === 'window') return { playerSlots: [{ name: 'iron_pickaxe', slot: 36 }] };
        if (what === 'state') {
          if (!digs && !sidesteps) return { pos: stand, inventory: { iron_pickaxe: 1 } };
          refreshes++;
          if (state === 'throws' || sidestep) throw new Error('state observation failed');
          return state === 'missing' ? {} : { pos: { ...stand, x: NaN } };
        }
        assert.equal(what, 'blocks');
        return knownBlocks(positions, (p) => coordKey(p) === coordKey(ore) ? 'coal_ore' : 'air');
      },
      find: async ({ kind }) => kind === 'blocks' ? [{ pos: ore, block: 'coal_ore' }] : [],
      dig: async () => {
        digs++;
        return { status: 'blocked', reason: 'paused_by_reflex', dispatch: 'notSent', effects: 'confirmed' };
      },
      move: async ({ work, awayFrom }) => {
        if (work) return workReached(work, stand);
        assert.ok(awayFrom);
        sidesteps++;
        return { status: 'ok', reached: true, pos: { ...stand, x: NaN }, effects: 'confirmed' };
      },
    };
    const res = await PLAYBOOK_MODULES.gather.run(
      { item: 'coal', net_gain: 1, route: 'safe' }, { mc, helpers: createHelpers(mc), budget: { nearLimit: () => false } },
    );
    assert.equal(digs, sidestep ? 0 : 1);
    assert.equal(sidesteps, sidestep ? 1 : 0);
    assert.equal(refreshes, 1);
    assert.deepEqual([res.status, res.reason, res.effects], sidestep ? ['escalate', 'no_stance', 'confirmed']
      : ['checkpoint', 'paused_by_reflex', 'confirmed']);
  }
});

test('R6F-B (transfer & helpers): transfer emits per-item confirmedByItem alongside scalar confirmed for fetch, stash, and buildReceipt compaction', async () => {
  const makeChestTransferMc = ({ mode, initialContainer, initialPlayer }) => {
    const containerSlots = initialContainer.map((s) => ({ ...s }));
    const playerSlots = initialPlayer.map((s) => ({ ...s }));
    const toInventory = () => {
      const inv = {};
      for (const s of playerSlots) {
        if (s.count > 0) inv[s.name] = (inv[s.name] ?? 0) + s.count;
      }
      return inv;
    };
    const invStart = 27;
    const findSlotArr = (slotIdx) => (slotIdx < invStart ? { arr: containerSlots, key: slotIdx } : { arr: playerSlots, key: slotIdx - 18 });
    return {
      observe: async ({ what }) => {
        if (what === 'state') {
          const used = playerSlots.filter((s) => s.count > 0).length;
          return { pos: { x: 0, y: 64, z: 0 }, health: 20, food: 20, inventory: toInventory(), emptySlots: Math.max(0, 36 - used) };
        }
        if (what === 'containers') return { containers: [] };
        return {
          id: mode === 'fetch' ? 101 : 102,
          type: 'generic_9x3',
          isPlayerInventory: false,
          inventoryStart: invStart,
          windowGeneration: 1,
          containerSlots: containerSlots.filter((s) => s.count > 0).map((s) => ({ ...s })),
          playerSlots: playerSlots.filter((s) => s.count > 0).map((s) => ({ ...s })),
        };
      },
      find: async () => [{ block: 'chest', pos: { x: 1, y: 64, z: 0 }, distance: 1 }],
      use: async () => ({ status: 'ok', window: { id: mode === 'fetch' ? 101 : 102, generation: 1 }, effects: 'confirmed' }),
      window: async (args) => {
        if (args.action === 'close') return { status: 'ok', effects: 'confirmed' };
        const from = args.from ?? args.slot;
        const { arr: srcArr, key: srcKey } = findSlotArr(from);
        const src = srcArr.find((s) => s.slot === srcKey);
        const count = args.count ?? src?.count;
        if (!src || src.count < count) return { status: 'failed', reason: 'source_empty', effects: 'confirmed' };
        const opposite = from < invStart ? playerSlots : containerSlots;
        const offset = from < invStart ? invStart : 0;
        const to = args.to ?? Array.from({ length: 27 }, (_, n) => offset + n).find((slot) =>
          !opposite.some((s) => s.slot === findSlotArr(slot).key && s.count > 0));
        const { arr: dstArr, key: dstKey } = findSlotArr(to);
        const beforeSrc = { ...src };
        src.count -= count;
        const afterSrc = src.count > 0 ? { ...src } : null;
        let dst = dstArr.find((s) => s.slot === dstKey);
        const beforeDst = dst ? { ...dst } : null;
        if (dst) {
          dst.count += count;
        } else {
          dst = { slot: dstKey, name: src.name, count, maxStackSize: src.maxStackSize ?? 64 };
          dstArr.push(dst);
        }
        return {
          status: 'ok',
          count,
          changedSlots: [
            { slot: from, before: beforeSrc, after: afterSrc },
            { slot: to, before: beforeDst, after: { ...dst } },
          ],
          effects: 'confirmed',
        };
      },
    };
  };

  // 1. Multi-item fetch emits scalar confirmed: 6 AND confirmedByItem: { coal: 2, iron_ingot: 4 }.
  const fetchMc = makeChestTransferMc({
    mode: 'fetch',
    initialContainer: [
      { slot: 0, name: 'coal', count: 10, maxStackSize: 64 },
      { slot: 1, name: 'iron_ingot', count: 8, maxStackSize: 64 },
    ],
    initialPlayer: [],
  });
  const fetchOk = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'fetch', items: [{ item: 'coal', count: 2 }, { item: 'iron_ingot', count: 4 }] },
    { mc: fetchMc, helpers: createHelpers(fetchMc), budget: { nearLimit: () => false } }
  );
  assert.equal(fetchOk.status, 'ok');
  assert.equal(fetchOk.confirmed, 6);
  assert.equal(fetchOk.remaining, 0);
  assert.deepEqual(fetchOk.confirmedByItem, { coal: 2, iron_ingot: 4 });

  // 2. Multi-item stash emits scalar confirmed: 6 AND confirmedByItem: { coal: 2, iron_ingot: 4 }.
  const stashMc = makeChestTransferMc({
    mode: 'stash',
    initialContainer: [],
    initialPlayer: [
      { slot: 9, name: 'coal', count: 5, maxStackSize: 64 },
      { slot: 10, name: 'iron_ingot', count: 6, maxStackSize: 64 },
    ],
  });
  const stashOk = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'stash', items: [{ item: 'coal', count: 2 }, { item: 'iron_ingot', count: 4 }] },
    { mc: stashMc, helpers: createHelpers(stashMc), budget: { nearLimit: () => false } }
  );
  assert.equal(stashOk.status, 'ok');
  assert.equal(stashOk.confirmed, 6);
  assert.equal(stashOk.remaining, 0);
  assert.deepEqual(stashOk.confirmedByItem, { coal: 2, iron_ingot: 4 });

  // 3. Partial shortfall fetch still emits exact confirmedByItem moved so far alongside scalar confirmed.
  const partialMc = makeChestTransferMc({
    mode: 'fetch',
    initialContainer: [
      { slot: 0, name: 'coal', count: 2, maxStackSize: 64 },
      { slot: 1, name: 'iron_ingot', count: 1, maxStackSize: 64 },
    ],
    initialPlayer: [],
  });
  const fetchShort = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'fetch', items: [{ item: 'coal', count: 2 }, { item: 'iron_ingot', count: 4 }] },
    { mc: partialMc, helpers: createHelpers(partialMc), budget: { nearLimit: () => false } }
  );
  assert.equal(fetchShort.status, 'escalate');
  assert.equal(fetchShort.confirmed, 3);
  assert.equal(fetchShort.remaining, 3);
  assert.deepEqual(fetchShort.confirmedByItem, { coal: 2, iron_ingot: 1 });

  // 4. Zero moved omits confirmedByItem, and helpers.buildReceipt preserves confirmedByItem even over 400 bytes.
  const emptyMc = makeChestTransferMc({ mode: 'fetch', initialContainer: [], initialPlayer: [] });
  const fetchEmpty = await PLAYBOOK_MODULES.transfer.run(
    { mode: 'fetch', items: [{ item: 'coal', count: 2 }, { item: 'iron_ingot', count: 4 }] },
    { mc: emptyMc, helpers: createHelpers(emptyMc), budget: { nearLimit: () => false } }
  );
  assert.equal(fetchEmpty.status, 'escalate');
  assert.equal(fetchEmpty.confirmed, 0);
  assert.equal(fetchEmpty.confirmedByItem, undefined);

  const compacted = createHelpers(null).buildReceipt({
    status: 'ok',
    playbook: 'transfer',
    confirmed: 6,
    confirmedByItem: { coal: 2, iron_ingot: 4 },
    remaining: 0,
    reason: 'x'.repeat(120),
    decision: ['a', 'b', 'c'],
    checkpoint: { pad: 'y'.repeat(250) },
    stateSummary: { pos: { x: 1, y: 64, z: 1 }, health: 20, food: 20, freeSlots: 30, extra: 'z'.repeat(120) },
  });
  assert.equal(compacted.confirmed, 6);
  assert.deepEqual(compacted.confirmedByItem, { coal: 2, iron_ingot: 4 });
});

test('Stream P: helpers consolidation, retryOnReflexPause, eatIfNeeded, sweepDrops, moveSegmented outOfRange, and isSafeToBreak water/sand', async () => {
  // 1. retryOnReflexPause skips blind 300ms wait after ActionArbiter already awaited pausePromise (only waits when retryOn warrants or explicit waitMs).
  let reflexWaits = 0;
  let reflexAttempt = 0;
  const noWaitReflexMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 } }),
    wait: async () => { reflexWaits++; return { status: 'ok', effects: 'confirmed' }; },
  };
  const noWaitRes = await createHelpers(noWaitReflexMc).retryOnReflexPause(async () => {
    reflexAttempt++;
    return reflexAttempt === 1
      ? { status: 'blocked', reason: 'paused_by_reflex', effects: 'confirmed' }
      : { status: 'ok', effects: 'confirmed' };
  });
  assert.equal(noWaitRes.status, 'ok');
  assert.equal(reflexWaits, 0, 'retryOnReflexPause must not blindly mc.wait(300) without retryOn/waitMs');

  // 2. eatIfNeeded retries cleanly across >3 dry paused_by_reflex events (including equip) while aborting fatally on effects === 'unknown'.
  let eatUseCount = 0;
  let eatFood = 8;
  const reflexEatMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 }, food: eatFood, inventory: { bread: 4 }, equipment: {} }),
    equip: async () => ({ status: 'ok', equipped: true, effects: 'confirmed' }),
    use: async () => {
      eatUseCount++;
      if (eatUseCount <= 4) return { status: 'blocked', reason: 'paused_by_reflex', effects: 'confirmed' };
      eatFood = 13;
      return { status: 'ok', effects: 'confirmed' };
    },
    wait: async () => ({ status: 'ok', effects: 'confirmed' }),
  };
  const eatReflexRes = await createHelpers(reflexEatMc).eatIfNeeded(null, { minFood: 12 });
  assert.equal(eatReflexRes.reachedTarget, true, JSON.stringify(eatReflexRes));
  assert.equal(eatReflexRes.ate, true);

  let unkEatCalls = 0;
  const unkEatMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 }, food: 6, inventory: { bread: 2 }, equipment: {} }),
    equip: async () => ({ status: 'ok', equipped: true, effects: 'confirmed' }),
    use: async () => { unkEatCalls++; return { status: 'blocked', reason: 'paused_by_reflex', effects: 'unknown' }; },
  };
  const unkEatRes = await createHelpers(unkEatMc).eatIfNeeded(null, { minFood: 12 });
  assert.equal(unkEatRes.fatal, true);
  assert.equal(unkEatRes.reason, 'unconfirmed_effect');
  assert.equal(unkEatCalls, 1);

  // 3. Unified helpers.sweepDrops obeys collectDrops:false, re-queries live drops, and skips 250ms mc.wait on blocked/reached:false moves.
  const hSweep = createHelpers({
    find: async () => { throw new Error('must not query drops when collectDrops:false'); },
  });
  const noCollectSweep = await hSweep.sweepDrops({ collectDrops: false });
  assert.equal(noCollectSweep.fatal, null);

  let blockedSweepWaits = 0;
  let liveFindCalls = 0;
  const blockedSweepMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 }, inventory: {} }),
    find: async () => {
      liveFindCalls++;
      return liveFindCalls <= 2 ? [{ id: 301, item: 'coal', pos: { x: 3, y: 64, z: 0 }, distance: 3 }] : [];
    },
    move: async () => ({ status: 'blocked', reached: false, reason: 'no_path', pos: { x: 0, y: 64, z: 0 }, effects: 'confirmed' }),
    wait: async () => { blockedSweepWaits++; return { status: 'ok', effects: 'confirmed' }; },
  };
  await createHelpers(blockedSweepMc).sweepDrops({ origin: { x: 0, y: 64, z: 0 }, match: 'coal' });
  assert.equal(blockedSweepWaits, 0, 'sweepDrops must not call 250ms wait when move is blocked / reached:false');

  // 4. moveSegmented never falsely marks a walled-off opts.near target reached solely by Euclidean center distance.
  let wallMoveCalls = 0;
  const walledNearMc = {
    observe: async () => ({ pos: { x: 1.5, y: 64, z: 0.5 } }),
    move: async () => {
      wallMoveCalls++;
      return { status: 'blocked', dispatch: 'notSent', reached: false, reason: 'no_path', pos: { x: 1.5, y: 64, z: 0.5 }, effects: 'confirmed' };
    },
  };
  const walledNearRes = await createHelpers(walledNearMc).moveSegmented(
    { x: 4, y: 64, z: 0 },
    { near: { x: 4, y: 64, z: 0 }, range: 3.5, route: 'safe' }
  );
  assert.ok(wallMoveCalls >= 1, 'Must test reach via mc.move instead of Euclidean shortcut for walled-off near target');
  assert.equal(walledNearRes.reached, false, 'Walled-off near target must NOT falsely return reached:true');

  // 5. isSafeToBreak relaxes over-defensive side water & self-falling columns while guarding lava & default ceiling hazards.
  const waterSideBox = {
    min: { x: 0, y: 63, z: 0 },
    max: { x: 2, y: 65, z: 2 },
    size: { x: 3, y: 3, z: 3 },
    palette: ['stone', 'air', 'water', 'coal_ore', 'gravel'],
    rle: [
      [0, 9], // y=63 stone
      [0, 3], [2, 1], [3, 1], [0, 4], // y=64: (0,64,1)=water, (1,64,1)=coal_ore
      [1, 9], // y=65 air
    ],
    complete: true,
  };
  const wsGrid = decodeBox(waterSideBox);
  assert.equal(isSafeToBreak(wsGrid, 1, 64, 1), true, 'Horizontal side water should not blanket-block breaking');
  wsGrid.set(1, 65, 1, 'water');
  assert.equal(isSafeToBreak(wsGrid, 1, 64, 1), false, 'Water above still blocked by default');
  assert.equal(isSafeToBreak(wsGrid, 1, 64, 1, { allowWater: true }), true, 'Underwater open_face allowed when allowWater:true');
  wsGrid.set(1, 64, 1, 'gravel');
  wsGrid.set(1, 65, 1, 'gravel');
  assert.equal(isSafeToBreak(wsGrid, 1, 64, 1), true, 'Digging gravel under gravel should be allowed');
});

test('Stream P: gather open faces first, bounded transit, collectDrops:false, and no retry after a blocked settle move', async () => {
  // 1. exposedOnly: 'open_face' queried BEFORE buried fallback; distant vein never gets implicit maxPlace:32; single safety probe per block.
  const findQueries = [];
  const moveQueries = [];
  let blockObsPerDig = 0;
  let brokenOpen = false;
  const openFirstMc = {
    observe: async ({ what, min, max, positions }) => {
      if (what === 'window') return { playerSlots: [{ name: 'iron_pickaxe', slot: 36 }] };
      if (what === 'state') {
        return {
          pos: moveQueries.length > 0 ? { x: 19.5, y: 64, z: 0.5 } : { x: 0.5, y: 64, z: 0.5 },
          food: 20,
          inventory: { iron_pickaxe: 1, raw_iron: brokenOpen ? 1 : 0 },
          emptySlots: 30,
        };
      }
      if (what === 'blocks') {
        blockObsPerDig++;
        return {
          blocks: positions.map((p) => ({
            pos: p,
            state: 'known',
            block: (p.x === 21 && p.y === 64 && p.z === 0 && !brokenOpen) ? 'iron_ore' : (p.y <= 63 ? 'stone' : 'air'),
          })),
        };
      }
      const rle = [];
      for (let y = min.y; y <= max.y; y++) {
        for (let z = min.z; z <= max.z; z++) {
          for (let x = min.x; x <= max.x; x++) {
            rle.push([y <= 63 ? 0 : (x === 21 && y === 64 && z === 0 && !brokenOpen ? 2 : 1), 1]);
          }
        }
      }
      return { min, max, size: { x: max.x - min.x + 1, y: max.y - min.y + 1, z: max.z - min.z + 1 }, palette: ['stone', 'air', 'iron_ore'], rle, complete: true };
    },
    find: async (args) => {
      findQueries.push(args);
      if (args.kind === 'blocks' && args.exposedOnly === 'open_face' && !brokenOpen) {
        return [{ block: 'iron_ore', pos: { x: 21, y: 64, z: 0 }, samplePos: { x: 21, y: 64, z: 0 }, count: 1, distance: 21 }];
      }
      return [];
    },
    move: async (args) => {
      moveQueries.push(args);
      return workReached(args.work, { x: 19.5, y: 64, z: 0.5 });
    },
    dig: async () => {
      brokenOpen = true;
      return { status: 'ok', broken: true, effects: 'confirmed' };
    },
    wait: async () => ({ status: 'ok', effects: 'confirmed' }),
  };
  const openRes = await PLAYBOOK_MODULES.gather.run(
    { item: 'iron', net_gain: 1, radius: 32, collectDrops: false },
    { mc: openFirstMc, helpers: createHelpers(openFirstMc), checkpoint: (c) => c, emit: async () => {}, budget: { nearLimit: () => false } }
  );
  assert.equal(openRes.status, 'ok');
  assert.equal(findQueries[0].exposedOnly, 'open_face');
  assert.equal(findQueries.some((q) => q.kind === 'drops'), false, 'collectDrops:false must never query drops');
  assert.ok(moveQueries[0].maxPlace === 0, `Distant initial transit must not pass implicit maxPlace:32 (got ${moveQueries[0].maxPlace})`);
  assert.equal(blockObsPerDig, 1, `Expected single safety probe per block (got ${blockObsPerDig})`);

  // 2. After a work face is reached, a failed settle must not trigger a second dig from the same unstable stance.
  let stanceDigCalls = 0, stanceMoveCalls = 0;
  const blockedStanceMc = {
    observe: async ({ what, min, max, positions }) => {
      if (what === 'window') return { playerSlots: [{ name: 'iron_pickaxe', slot: 36 }] };
      if (what === 'state') return { pos: { x: 0.5, y: 64, z: 0.5 }, food: 20, inventory: { iron_pickaxe: 1 }, emptySlots: 30 };
      if (what === 'blocks') {
        return {
          blocks: positions.map((p) => ({
            pos: p,
            state: 'known',
            block: (p.x === 2 && p.y === 64 && p.z === 0) ? 'coal_ore' : (p.y <= 63 ? 'stone' : 'air'),
          })),
        };
      }
      const rle = [];
      for (let y = min.y; y <= max.y; y++) {
        for (let z = min.z; z <= max.z; z++) {
          for (let x = min.x; x <= max.x; x++) {
            rle.push([y <= 63 ? 0 : (x === 2 && y === 64 && z === 0 ? 2 : 1), 1]);
          }
        }
      }
      return { min, max, size: { x: max.x - min.x + 1, y: max.y - min.y + 1, z: max.z - min.z + 1 }, palette: ['stone', 'air', 'coal_ore'], rle, complete: true };
    },
    find: async ({ kind }) => kind === 'blocks' ? [{ block: 'coal_ore', pos: { x: 2, y: 64, z: 0 }, samplePos: { x: 2, y: 64, z: 0 }, count: 1, distance: 2 }] : [],
    dig: async () => { stanceDigCalls++; return { status: 'blocked', dispatch: 'notSent', reason: 'no_approach_stance', effects: 'confirmed' }; },
    move: async ({ work }) => ++stanceMoveCalls === 1 ? workReached(work, { x: 0.5, y: 64, z: 0.5 }) :
      { status: 'blocked', reached: false, reason: 'no_path', pos: { x: 0.5, y: 64, z: 0.5 }, effects: 'confirmed' },
    wait: async () => ({ status: 'ok', effects: 'confirmed' }),
  };
  const blockedStanceRes = await PLAYBOOK_MODULES.gather.run(
    { item: 'coal', net_gain: 1, radius: 16, maxRetries: 1 },
    { mc: blockedStanceMc, helpers: createHelpers(blockedStanceMc), checkpoint: (c) => c, emit: async () => {}, budget: { nearLimit: () => false } }
  );
  assert.equal(blockedStanceRes.status, 'escalate');
  assert.equal(stanceMoveCalls, 2);
  assert.equal(stanceDigCalls, 1, 'Blocked stance move must not trigger false-moved second mc.dig');
});

test('Stream P: travel entity retry with fresh pos; sustain auto shield + regen wait; produce single below-check + dynamic wait; tend drop sweep', async () => {
  // 1. travel mode:'entity' retries boundedly with updated target position after transient no_stance / search_budget.
  let entFind = 0;
  let entMove = 0;
  const retryEntMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 } }),
    find: async () => {
      entFind++;
      return [{ id: 77, name: 'villager', pos: { x: entFind === 1 ? 8 : 10, y: 64, z: 0 } }];
    },
    move: async () => {
      entMove++;
      if (entMove === 1) return { status: 'blocked', reached: false, reason: 'no_stance', pos: { x: 3, y: 64, z: 0 }, effects: 'confirmed' };
      return { status: 'ok', reached: true, pos: { x: 9, y: 64, z: 0 }, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
    },
  };
  const retryEntRes = await PLAYBOOK_MODULES.travel.run(
    { mode: 'entity', name: 'villager' },
    { mc: retryEntMc, helpers: createHelpers(retryEntMc), budget: { nearLimit: () => false } }
  );
  assert.equal(retryEntRes.status, 'ok', JSON.stringify(retryEntRes));
  assert.equal(entMove, 2);
  assert.ok(entFind >= 2);

  // 2. sustain({ needs:['auto'] }) equips bagged shield into empty offhand without crafting, and never displaces existing offhand.
  const eqAuto = { hand: 'iron_pickaxe', offhand: null };
  let craftCallsAuto = 0;
  const autoShieldMc = {
    observe: async () => ({
      pos: { x: 0, y: 64, z: 0 },
      health: 20,
      food: 20,
      inventory: { iron_pickaxe: 1, shield: 1, iron_ingot: 6, oak_planks: 6 },
      equipment: { ...eqAuto },
    }),
    equip: async ({ item, destination }) => {
      eqAuto[destination === 'off-hand' ? 'offhand' : destination] = item;
      return { status: 'ok', equipped: true, effects: 'confirmed' };
    },
    window: async () => { craftCallsAuto++; return { status: 'ok', effects: 'confirmed' }; },
  };
  const autoShieldRes = await PLAYBOOK_MODULES.sustain.run(
    { needs: ['auto'] },
    { mc: autoShieldMc, helpers: createHelpers(autoShieldMc), budget: { nearLimit: () => false } }
  );
  assert.equal(autoShieldRes.status, 'ok');
  assert.equal(eqAuto.offhand, 'shield');
  assert.equal(craftCallsAuto, 0);

  let totemEquipCalls = 0;
  const keepOffhandMc = {
    observe: async () => ({
      pos: { x: 0, y: 64, z: 0 },
      health: 20,
      food: 20,
      inventory: { iron_pickaxe: 1, shield: 1 },
      equipment: { hand: 'iron_pickaxe', offhand: 'totem_of_undying' },
    }),
    equip: async () => { totemEquipCalls++; return { status: 'ok', equipped: true, effects: 'confirmed' }; },
  };
  const keepOffhandRes = await PLAYBOOK_MODULES.sustain.run(
    { needs: ['auto'] },
    { mc: keepOffhandMc, helpers: createHelpers(keepOffhandMc), budget: { nearLimit: () => false } }
  );
  assert.equal(keepOffhandRes.status, 'ok');
  assert.equal(totemEquipCalls, 0);

  // 3. sustain post-eat health regen waits across realistic >600ms regen window when food >= 18 and health climbs.
  let regenFood = 10;
  let regenHealth = 8;
  let regenWaitTotal = 0;
  let regenWaits = 0;
  const regenMc = {
    observe: async () => ({ pos: { x: 0, y: 64, z: 0 }, health: regenHealth, food: regenFood, inventory: { bread: 4 }, equipment: {} }),
    equip: async () => ({ status: 'ok', equipped: true, effects: 'confirmed' }),
    use: async () => { regenFood = Math.min(20, regenFood + 5); return { status: 'ok', effects: 'confirmed' }; },
    wait: async ({ durationMs }) => {
      regenWaits++;
      regenWaitTotal += durationMs;
      if (regenWaits >= 2 || regenWaitTotal >= 1500) regenHealth = 14;
      return { status: 'ok', effects: 'confirmed' };
    },
  };
  const regenRes = await PLAYBOOK_MODULES.sustain.run(
    { needs: ['food'], minFood: 14, minHealth: 12 },
    { mc: regenMc, helpers: createHelpers(regenMc), budget: { nearLimit: () => false } }
  );
  assert.equal(regenRes.status, 'ok', JSON.stringify(regenRes));
  assert.ok(regenWaitTotal > 600, `Expected regen wait > 600ms, got ${regenWaitTotal}ms`);

  // 4. produce collapses 2 inside-window verifyBelowSafe probes into 1, and estimates dynamic furnace delay from win.properties.
  let blockObsInsideWin = 0;
  let winOpenedProd = false;
  let prodPoll = 0;
  const prodWaitDurations = [];
  const prodOptMc = {
    observe: async ({ what, positions }) => {
      if (what === 'state') return { pos: { x: 0, y: 64, z: 0 }, inventory: { raw_iron: 1, coal: 1 } };
      if (what === 'blocks') {
        if (winOpenedProd) blockObsInsideWin++;
        return { blocks: positions.map((pos) => ({ pos, state: 'known', block: pos.y === 63 ? 'stone' : 'furnace' })) };
      }
      prodPoll++;
      return {
        id: 21,
        type: 'furnace',
        isPlayerInventory: false,
        inventoryStart: 3,
        windowGeneration: 1,
        properties: { 0: 200, 2: prodWaitDurations.length === 0 ? 185 : 200, 3: 200 },
        containerSlots: prodWaitDurations.length > 0 ? [{ slot: 2, name: 'iron_ingot', count: 1 }] : [],
        playerSlots: [{ slot: 9, name: 'raw_iron', count: 1 }, { slot: 10, name: 'coal', count: 1 }],
      };
    },
    use: async () => { winOpenedProd = true; return { status: 'ok', window: { id: 21, generation: 1, type: 'furnace' }, effects: 'confirmed' }; },
    wait: async ({ durationMs }) => { prodWaitDurations.push(durationMs); return { status: 'ok', effects: 'confirmed' }; },
    window: async () => ({ status: 'ok', count: 1, effects: 'confirmed' }),
  };
  const prodOptRes = await PLAYBOOK_MODULES.produce.run(
    { method: 'smelt', input: 'raw_iron', count: 1, furnacePos: { x: 1, y: 64, z: 0 } },
    { mc: prodOptMc, helpers: createHelpers(prodOptMc), budget: { nearLimit: () => false } }
  );
  assert.equal(prodOptRes.status, 'ok');
  assert.equal(blockObsInsideWin, 1, `Expected 1 verifyBelowSafe check inside window, got ${blockObsInsideWin}`);
  assert.ok(prodWaitDurations[0] > 0 && prodWaitDurations[0] < 1500, `Expected dynamic delay from cookProgress 185/200 (<1500ms), got ${prodWaitDurations[0]}ms`);

  // 5. tend sweeps harvested crop drops (not only 1 seed) via unified helpers.sweepDrops.
  const tendMovedDrops = [];
  let wheatBag = 0;
  let cropDropTaken = false;
  const tendDropMc = {
    observe: async ({ what }) => {
      if (what === 'state') return { pos: { x: 0.5, y: 64, z: 0.5 }, inventory: { wheat_seeds: 2, wheat: wheatBag } };
      return { blocks: [{ pos: { x: 1, y: 64, z: 0 }, state: 'known', block: 'wheat', properties: { age: 7 } }] };
    },
    find: async ({ kind }) => {
      if (kind === 'blocks') return [{ pos: { x: 1, y: 64, z: 0 }, block: 'wheat' }];
      if (kind === 'drops' && !cropDropTaken) return [{ id: 501, item: 'wheat', pos: { x: 1.5, y: 64, z: 0.5 }, distance: 1 }];
      return [];
    },
    dig: async () => ({ status: 'ok', broken: true, effects: 'confirmed' }),
    equip: async () => ({ status: 'ok', equipped: true, effects: 'confirmed' }),
    use: async () => ({ status: 'ok', confirmed: true, effects: 'confirmed' }),
    move: async (args) => {
      tendMovedDrops.push(args.entityId);
      if (args.entityId === 501) { cropDropTaken = true; wheatBag = 1; }
      return { status: 'ok', reached: true, collected: true, pos: { x: 1.5, y: 64, z: 0.5 }, effects: 'confirmed' };
    },
  };
  const tendDropRes = await PLAYBOOK_MODULES.tend.run(
    { target: 'wheat', action: 'harvest', radius: 6 },
    { mc: tendDropMc, helpers: createHelpers(tendDropMc), budget: { nearLimit: () => false } }
  );
  assert.equal(tendDropRes.status, 'ok');
  assert.equal(tendMovedDrops.includes(501), true, 'tend must sweep harvested crop drops via helpers.sweepDrops');
});

test('Phase 2 playbook regressions: flora fast path, wood/table produce, travel 96m username, tend unknown age, buildReceipt checkpoint', async () => {
  // 1. gather resolves item: 'wheat_seeds' without explicit blocks and sweeps flora in minimal API calls.
  let floraObsCount = 0;
  let floraDigCount = 0;
  const blades = Array.from({ length: 8 }, (_, i) => ({ x: 10 + (i % 4), y: 64, z: 10 + Math.floor(i / 4) }));
  const broken = new Set();
  const floraMc = {
    observe: async ({ what }) => {
      if (what === 'state') {
        floraObsCount++;
        return { pos: { x: 10.5, y: 64, z: 10.5 }, food: 20, inventory: { wheat_seeds: broken.size >= 8 ? 3 : 0 }, emptySlots: 30 };
      }
      return { blocks: [] };
    },
    find: async ({ kind, names }) => {
      if (kind === 'blocks') {
        assert.ok(Array.isArray(names) && names.includes('grass') && names.includes('tall_grass'));
        return blades.filter((p) => !broken.has(`${p.x},${p.y},${p.z}`)).map((pos) => ({ pos, block: 'grass' }));
      }
      return [];
    },
    move: async ({ near }) => ({ status: 'ok', reached: true, pos: { x: near.x + 0.5, y: near.y, z: near.z + 0.5 }, effects: 'confirmed' }),
    dig: async ({ pos }) => {
      floraDigCount++;
      broken.add(`${pos.x},${pos.y},${pos.z}`);
      return { status: 'ok', broken: true, effects: 'confirmed' };
    },
  };
  const floraRes = await PLAYBOOK_MODULES.gather.run(
    { item: 'wheat_seeds', net_gain: 3, radius: 32, silent: true },
    { mc: floraMc, helpers: createHelpers(floraMc), budget: { nearLimit: () => false } }
  );
  assert.equal(floraRes.status, 'ok', JSON.stringify(floraRes));
  assert.equal(floraDigCount, 8);
  assert.ok(floraObsCount <= 4, `Flora sweep should avoid per-blade state/block observes (saw ${floraObsCount})`);

  // 2. produce(wooden_pickaxe, count=2) places table onto grass cell, crafts sticks from planks, and avoids BAD_ARGUMENT.
  const prodBody = new FakeBodyAdapter({
    position: { x: 0.5, y: 64, z: 0.5 },
    inventory: { oak_planks: 8, crafting_table: 1 },
  });
  prodBody.connect('local', 1);
  for (let x = -2; x <= 2; x++) {
    for (let z = -2; z <= 2; z++) {
      prodBody.setBlock({ x, y: 63, z }, 'stone');
      if (x !== 0 || z !== 0) prodBody.setBlock({ x, y: 64, z }, 'grass');
    }
  }
  const prodExec = prodBody.execute.bind(prodBody);
  const prodCtx = makeBodyCtx(prodBody);
  const prodMc = Object.fromEntries(
    ['observe', 'find', 'wait', 'look', 'control', 'move', 'equip', 'use', 'dig', 'attack', 'drop', 'window', 'say']
      .map((k) => [k, (args) => prodExec(`mc.${k}`, args, prodCtx)])
  );
  const prodRes = await PLAYBOOK_MODULES.produce.run(
    { item: 'wooden_pickaxe', count: 2, silent: true },
    { mc: prodMc, helpers: createHelpers(prodMc), budget: { nearLimit: () => false } }
  );
  assert.equal(prodRes.status, 'ok', JSON.stringify(prodRes));
  assert.equal(prodBody.count('wooden_pickaxe'), 2);
  assert.equal(prodBody.count('crafting_table'), 0);

  // 3. travel({ player: 'Alex' }) passes username and radius 96 to mc.find.
  const travelFindArgs = [];
  const travelMc = {
    observe: async () => ({ pos: { x: 0.5, y: 64, z: 0.5 }, food: 20 }),
    find: async (args) => {
      travelFindArgs.push(args);
      return [{ id: 99, type: 'player', username: 'Alex', name: 'player', pos: { x: 84.5, y: 64, z: 0.5 } }];
    },
    move: async () => ({ status: 'ok', reached: true, pos: { x: 83.5, y: 64, z: 0.5 }, edits: { broken: 0, placed: 0 }, effects: 'confirmed' }),
  };
  const travelRes = await PLAYBOOK_MODULES.travel.run(
    { player: 'Alex', silent: true },
    { mc: travelMc, helpers: createHelpers(travelMc), budget: { nearLimit: () => false } }
  );
  assert.equal(travelRes.status, 'ok', JSON.stringify(travelRes));
  assert.equal(travelFindArgs[0].username, 'Alex');
  assert.equal(travelFindArgs[0].radius, 96);

  // 4. tend rejects crops whose age property is undefined (unknown) and does not harvest them.
  let tendDug = 0;
  const tendUnknownMc = {
    observe: async ({ what }) => (what === 'state'
      ? { pos: { x: 0.5, y: 64, z: 0.5 }, inventory: { wheat_seeds: 2 } }
      : { blocks: [{ pos: { x: 1, y: 64, z: 0 }, state: 'known', block: 'wheat', properties: {} }] }),
    find: async () => [{ pos: { x: 1, y: 64, z: 0 }, block: 'wheat' }],
    dig: async () => { tendDug++; return { status: 'ok', broken: true, effects: 'confirmed' }; },
  };
  const tendUnknownRes = await PLAYBOOK_MODULES.tend.run(
    { target: 'wheat', action: 'harvest', radius: 6, silent: true },
    { mc: tendUnknownMc, helpers: createHelpers(tendUnknownMc), budget: { nearLimit: () => false } }
  );
  assert.equal(tendUnknownRes.status, 'ok');
  assert.equal(tendDug, 0, 'Missing age metadata must not harvest crop');

  // 5. buildReceipt compacts oversized checkpoint strings instead of dropping checkpoint outright.
  const receipt = createHelpers(null).buildReceipt({
    status: 'checkpoint',
    playbook: 'gather',
    confirmed: 12,
    remaining: 15,
    checkpoint: { initialCount: 0, blocksBroken: 96, note: 'z'.repeat(280) },
    reason: 'x'.repeat(200),
    decision: ['a', 'b', 'c'],
  });
  assert.ok(JSON.stringify(receipt).length <= 400);
  assert.equal(receipt.checkpoint?.initialCount, 0);
  assert.equal(receipt.checkpoint?.blocksBroken, 96);

  // 6. gather({ item: 'wheat_seeds', blocks: ['grass'] }) constrains block query to ['grass'] and never credits grass blocks as seeds.
  const explicitFindCalls = [];
  const explicitGatherMc = {
    observe: async () => ({ pos: { x: 0.5, y: 64, z: 0.5 }, food: 20, inventory: { grass: 5, wheat_seeds: 0 }, emptySlots: 30 }),
    find: async (args) => { explicitFindCalls.push(args); return []; },
  };
  const explicitGatherRes = await PLAYBOOK_MODULES.gather.run(
    { item: 'wheat_seeds', blocks: ['grass'], net_gain: 1, radius: 16, silent: true },
    { mc: explicitGatherMc, helpers: createHelpers(explicitGatherMc), budget: { nearLimit: () => false } }
  );
  assert.equal(explicitGatherRes.status, 'escalate');
  assert.equal(explicitGatherRes.confirmed, 0, 'Must not credit grass item as wheat_seeds');
  assert.equal(explicitFindCalls[0].name, 'grass');

  // 7. ensureCraftingTable retries alternate candidate cell on confirmed notSent occupied_by_entity without re-equipping,
  //    and tend(replant) reuses single confirmed seed equip across consecutive tiles.
  let tableEquips = 0;
  const tableUses = [];
  const retryTableMc = {
    observe: async ({ what }) => (what === 'state'
      ? { pos: { x: 83.54, y: 64, z: 0.5 }, inventory: { crafting_table: 1 }, emptySlots: 30 }
      : {
          blocks: [
            { pos: { x: 84, y: 64, z: 0 }, state: 'known', block: 'air' },
            { pos: { x: 82, y: 64, z: 0 }, state: 'known', block: 'air' },
            { pos: { x: 83, y: 64, z: 1 }, state: 'known', block: 'air' },
            { pos: { x: 84, y: 63, z: 0 }, state: 'known', block: 'grass_block' },
            { pos: { x: 82, y: 63, z: 0 }, state: 'known', block: 'grass_block' },
            { pos: { x: 83, y: 63, z: 1 }, state: 'known', block: 'grass_block' },
          ],
        }),
    find: async () => [],
    equip: async () => { tableEquips++; return { status: 'ok', equipped: true, effects: 'confirmed' }; },
    use: async (args) => {
      tableUses.push(args.aim.pos);
      if (args.aim.pos.x === 84) {
        return { status: 'blocked', dispatch: 'notSent', reason: 'occupied_by_entity', effects: 'confirmed' };
      }
      return { status: 'ok', confirmed: true, effects: 'confirmed' };
    },
  };
  const tblOk = await createHelpers(retryTableMc).ensureCraftingTable(null, { tolerateMissingFloor: false });
  assert.equal(tblOk.ok, true);
  assert.equal(tableEquips, 1, 'Must equip crafting_table only once across candidate placements');
  assert.ok(tableUses.length >= 2, 'Must advance to non-blocked candidate after occupied_by_entity');

  let replantEquips = 0;
  let replantUses = 0;
  const reuseEquipMc = {
    observe: async ({ what }) => (what === 'state'
      ? { pos: { x: 0.5, y: 64, z: 0.5 }, inventory: { wheat_seeds: 3 }, emptySlots: 30 }
      : { blocks: [0, 1, 2].map((dx) => ({ pos: { x: dx, y: 64, z: 0 }, state: 'known', block: 'air' })) }),
    find: async () => [0, 1, 2].map((dx) => ({ pos: { x: dx, y: 63, z: 0 }, block: 'farmland' })),
    equip: async () => { replantEquips++; return { status: 'ok', equipped: true, effects: 'confirmed' }; },
    use: async () => { replantUses++; return { status: 'ok', confirmed: true, effects: 'confirmed' }; },
  };
  const reuseRes = await PLAYBOOK_MODULES.tend.run(
    { target: 'wheat', action: 'replant', limit: 3, radius: 6, silent: true },
    { mc: reuseEquipMc, helpers: createHelpers(reuseEquipMc), budget: { nearLimit: () => false } }
  );
  assert.equal(reuseRes.status, 'ok');
  assert.equal(replantUses, 3);
  assert.equal(replantEquips, 1, 'tend replant must reuse confirmed seed equip across consecutive tiles');
});

test('gather flora sweep uses reach range >= 2.5, prefers flat same-Y grass, and exits stale batch after 4 move failures', async () => {
  // 1. Prefers flat same-Y grass (horiz 5, dy=0) over steep cliff grass (horiz 4, dy=+8) and passes range >= 2.5.
  const moveRanges = [];
  const digOrder = [];
  const posFlat = { x: 5, y: 64, z: 0 };
  const posCliff = { x: 4, y: 72, z: 0 };
  let dugFlat = false;
  const flatBiasMc = {
    observe: async () => ({ pos: { x: 0.5, y: 64, z: 0.5 }, food: 20, inventory: { wheat_seeds: dugFlat ? 1 : 0 }, emptySlots: 30 }),
    find: async ({ kind }) => (kind === 'blocks'
      ? [
          ...(!dugFlat ? [{ pos: posFlat, block: 'grass' }] : []),
          { pos: posCliff, block: 'grass' },
        ]
      : []),
    move: async (args) => {
      moveRanges.push(args.range);
      return { status: 'ok', reached: true, pos: { x: args.near.x, y: args.near.y, z: args.near.z }, effects: 'confirmed' };
    },
    dig: async ({ pos }) => {
      digOrder.push(pos);
      if (pos.x === posFlat.x && pos.y === posFlat.y) dugFlat = true;
      return { status: 'ok', broken: true, effects: 'confirmed' };
    },
  };
  const flatRes = await PLAYBOOK_MODULES.gather.run(
    { item: 'wheat_seeds', net_gain: 1, radius: 16, collectDrops: false, silent: true },
    { mc: flatBiasMc, helpers: createHelpers(flatBiasMc), budget: { nearLimit: () => false } }
  );
  assert.equal(flatRes.status, 'ok', JSON.stringify(flatRes));
  assert.deepEqual(digOrder[0], posFlat, 'Must dig flat same-Y grass before steeper cliff grass');
  assert.equal(moveRanges[0], 2, `Expected flora move range === 2, got ${moveRanges[0]}`);

  // 2. Exits stale batch after 4 consecutive move failures and refreshes mc.find cleanly.
  const unreachable = Array.from({ length: 6 }, (_, i) => ({ x: 10 + i, y: 64, z: 0 }));
  let findCalls = 0;
  let moveAttempts = 0;
  const abortBatchMc = {
    observe: async () => ({ pos: { x: 0.5, y: 64, z: 0.5 }, food: 20, inventory: { wheat_seeds: 0 }, emptySlots: 30 }),
    find: async ({ kind }) => {
      if (kind !== 'blocks') return [];
      findCalls++;
      return findCalls === 1 ? unreachable.map((pos) => ({ pos, block: 'grass' })) : [];
    },
    move: async (args) => {
      moveAttempts++;
      assert.equal(args.range, 2);
      return { status: 'blocked', reached: false, reason: 'search_budget', pos: { x: 0.5, y: 64, z: 0.5 }, effects: 'confirmed' };
    },
    dig: async () => { throw new Error('Should not dig unreachable grass'); },
  };
  const abortRes = await PLAYBOOK_MODULES.gather.run(
    { item: 'wheat_seeds', net_gain: 1, radius: 16, silent: true },
    { mc: abortBatchMc, helpers: createHelpers(abortBatchMc), budget: { nearLimit: () => false } }
  );
  assert.equal(abortRes.status, 'escalate');
  assert.equal(moveAttempts, 4, 'Must abort stale batch after 4 consecutive move failures');
  assert.equal(findCalls, 2, 'Must re-query mc.find after breaking out of stale batch');
});

test('Batch2 helpers moveSegmented stops hopeless far no_path retries while preserving near-miss range relaxation', async () => {
  const farRanges = [];
  const disconnectedFarMc = {
    observe: async () => ({ pos: { x: 0.5, y: 64, z: 0.5 } }),
    move: async (args) => {
      farRanges.push(args.range);
      return { status: 'blocked', dispatch: 'notSent', reached: false, reason: 'no_path', pos: { x: 0.5, y: 64, z: 0.5 }, effects: 'confirmed' };
    },
  };
  const farRes = await createHelpers(disconnectedFarMc).moveSegmented(
    { x: 20.5, y: 64, z: 0.5 },
    { range: 1.5, route: 'safe', maxBreak: 0, maxPlace: 0 }
  );
  assert.equal(farRes.reached, false);
  assert.equal(farRes.reason, 'no_path');
  assert.deepEqual(farRanges, [1.5]);

  const nearMissRanges = [];
  const nearMissMc = {
    observe: async () => ({ pos: { x: 0.5, y: 64, z: 0.5 } }),
    move: async (args) => {
      nearMissRanges.push(args.range);
      if (args.range < 2.2) {
        return { status: 'blocked', dispatch: 'notSent', reached: false, reason: 'no_stance', pos: { x: 0.5, y: 64, z: 0.5 }, effects: 'confirmed' };
      }
      return { status: 'ok', reached: true, pos: { x: 4.0, y: 64, z: 0.5 }, edits: { broken: 0, placed: 0 }, effects: 'confirmed' };
    },
  };
  const nearRes = await createHelpers(nearMissMc).moveSegmented(
    { x: 5.0, y: 64, z: 0.5 },
    { range: 1.5, route: 'safe', maxBreak: 0, maxPlace: 0 }
  );
  assert.equal(nearRes.reached, true);
  assert.deepEqual(nearMissRanges, [1.5, 2.3]);
});

test('buried waypoint fallback never submits a hundred-block coordinate or repeats identical search input', async () => {
  const start = { x: .5, y: -56, z: .5 }, final = { x: 148.5, y: -56, z: .5 };
  const calls = [], boxes = [];
  const mc = {
    observe: async args => {
      if (args.what === 'state') return { pos: start };
      const { min, max } = args;
      boxes.push({ min, max });
      return { min, max, palette: ['deepslate'], rle: [[0, 225]], complete: true };
    },
    move: async args => {
      calls.push(args);
      return { status: 'blocked', reached: false, dispatch: 'notSent', effects: 'confirmed', reason: 'search_budget', pos: start };
    },
  };
  const result = await createHelpers(mc).moveSegmented(final, { segmentDist: 24, maxBreak: 0, maxPlace: 0, maxRetries: 5 });
  assert.equal(result.reason, 'search_budget');
  assert.equal(result.reached, false);
  assert.equal(boxes.length, 1);
  assert.deepEqual(calls.map(c => c.range), [2.5, 3.5, 4.5]);
  assert.ok(calls.every(c => c.to.x - start.x <= 24 && c.to.x < final.x && c.maxBreak === 0 && c.maxPlace === 0));
});




