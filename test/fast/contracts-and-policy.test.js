import test from 'node:test';
import { API_DOC_FILES, renderApiDocs, renderApiDocFiles } from '../../scripts/gen-api-docs.mjs';
import { installPlugin } from '../../scripts/install-plugin.mjs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import {
  API_VERSION,
  LIMITS,
  MCP_TOOLS,
  MCP_TOOL_NAMES,
  SCRIPT_CAPABILITIES,
  PLAYBOOK_IDS,
  PLAYBOOK_SPECS,
  PLAYBOOK_CATALOG,
  PLAYBOOK_VALIDATORS,
  CONTRACT_PARAM_KEYS,
  getPlaybookSpec,
  validatePlaybookParams,
  normalizeRunScriptInvocation,
  ERROR_CODES,
  validateCapabilityArgs,
  rotateLogIfNeeded,
  ALL_BED_BLOCKS,
  PICKAXE_TIERS,
  TIER_TO_PICKAXE,
  BLOCK_REQUIRED_TIER,
  ARMOR_SLOT_RANK,
  WEAPON_RANK,
  isNonStackableItem,
  isHighValueDrop,
  FUEL_ITEMS_PER_UNIT,
  fuelUnitsFor,
  SMELT_COMPATIBILITY,
  smeltCategoryFor,
  compatibleFurnacesFor,
  ITEM_ZH_LABELS,
  formatItemZh,
  MINERAL_CATEGORY_ITEMS,
  matchResourceCategory,
  matchResourceCategoryLabel,
  SAFE_FOODS_RANKED,
  KNOWN_SAFE_FOODS,
  isSafeFood,
  isValidPoint,
  toCellKey,
  toRegionKey,
} from '../../dist/contracts/index.js';
import * as contracts from '../../dist/contracts/index.js';
import {
  OwnerRegistry,
  CommandPolicy,
  BlockWritePolicy,
  isHostileEntity,
  canSweepSafely,
  isOwnerStopPhrase,
} from '../../dist/policy/index.js';
import { getCapability } from '../../dist/contracts/capabilities.js';

test('V6 exposes exactly 8 MCP tools with no TTS/todo/skill bloat', () => {
  assert.deepEqual(MCP_TOOL_NAMES, [
    'status',
    'connect',
    'disconnect',
    'say',
    'get_events',
    'run_script',
    'stop',
    'memory',
  ]);
  assert.equal(MCP_TOOLS.length, 8);
});

test('validateCapabilityArgs enforces V5 whitelist, API_VERSION 2.0.0, and strict bounds', () => {
  assert.equal(API_VERSION, '2.0.0');
  const obs = validateCapabilityArgs('mc.observe', {});
  assert.deepEqual(obs, { what: 'state' });
  const found = validateCapabilityArgs('mc.find', { kind: 'blocks', name: 'oak_log' });
  assert.deepEqual(found, { kind: 'blocks', name: 'oak_log', radius: 24, limit: 16, exposedOnly: false, useTable: true });

  assert.throws(
    () => validateCapabilityArgs('mc.cheat.give', {}),
    (err) => err.code === ERROR_CODES.API_UNKNOWN
  );
  assert.throws(
    () => validateCapabilityArgs('mc.dig', { pos: { x: 0.5, y: 64, z: 0 } }),
    (err) => err.code === ERROR_CODES.BAD_ARGUMENT
  );
  assert.throws(
    () => validateCapabilityArgs('mc.move', { to: { x: 1, y: 64, z: 0 }, near: { x: 2, y: 64, z: 0 } }),
    (err) => err.code === ERROR_CODES.BAD_ARGUMENT
  );
  const safe = { to: { x: 1, y: 64, z: 0 }, route: 'safe' };
  for (const [budget, breaks, places] of [[{}, 0, 0], [{ maxBreak: 1, maxPlace: 0 }, 1, 0], [{ maxBreak: 2, maxPlace: 1 }, 2, 1], [{ maxBreak: 0, maxPlace: 0 }, 0, 0]]) {
    const move = validateCapabilityArgs('mc.move', { ...safe, ...budget });
    assert.deepEqual([move.maxBreak, move.maxPlace], [breaks, places]);
  }
  for (const budget of [{ maxBreak: 3 }, { maxPlace: 2 }]) {
    assert.throws(() => validateCapabilityArgs('mc.move', { ...safe, ...budget }), { code: ERROR_CODES.BAD_ARGUMENT });
  }
  assert.ok(SCRIPT_CAPABILITIES.some((c) => c.id === 'mc.use'));
});

test('mc.find validates an exact username only for entity queries', () => {
  assert.equal(validateCapabilityArgs('mc.find',{kind:'entities',username:'ZSHqwert'}).username,'ZSHqwert');
  const max='x'.repeat(64);
  assert.equal(validateCapabilityArgs('mc.find',{kind:'entities',username:max}).username,max);
  for (const opts of [{kind:'entities',username:''},{kind:'entities',username:max+'x'},
    {kind:'entities',username:42},{kind:'blocks',name:'stone',username:'ZSHqwert'}]) {
    assert.throws(()=>validateCapabilityArgs('mc.find',opts),{code:ERROR_CODES.BAD_ARGUMENT});
  }
});

test('unique V5 capabilities expose 13 orthogonal top-level primitives and disjoint callables', () => {
  const ids = SCRIPT_CAPABILITIES.map((s) => s.id), unique = new Set(ids);
  const expected = [
    'mc.observe', 'mc.find', 'mc.wait', 'mc.look', 'mc.control', 'mc.move',
    'mc.equip', 'mc.use', 'mc.dig', 'mc.attack', 'mc.drop', 'mc.window', 'mc.say',
  ];
  assert.deepEqual(ids, expected);
  assert.equal(unique.size, 13);
  for (const id of ids) assert.equal(id.slice(3).includes('.'), false);
  for (const readId of ['mc.observe', 'mc.find', 'mc.wait', 'mc.say']) {
    assert.equal(getCapability(readId).kind, 'read');
  }
  for (const writeId of ['mc.look', 'mc.control', 'mc.move', 'mc.equip', 'mc.use', 'mc.dig', 'mc.attack', 'mc.drop', 'mc.window']) {
    assert.equal(getCapability(writeId).kind, 'write');
  }
  assert.match(getCapability('mc.observe').returns, /\bBoxResult\b/);
  assert.match(getCapability('mc.observe').returns, /\bWindowSnapshot\b/);
});

test('mc.observe, mc.find, mc.use, mc.window, and mc.say enforce strict V5 contract validation', () => {
  const maxPositions = Array.from({ length: 128 }, (_, i) => ({ x: i, y: 64, z: 0 }));
  assert.equal(validateCapabilityArgs('mc.observe', { what: 'blocks', positions: maxPositions, includeProps: true }).positions.length, 128);
  assert.deepEqual(validateCapabilityArgs('mc.observe', {
    what: 'box',
    min: { x: 0, y: 64, z: 0 },
    max: { x: 7, y: 71, z: 7 },
    includeProps: true,
  }), {
    what: 'box',
    min: { x: 0, y: 64, z: 0 },
    max: { x: 7, y: 71, z: 7 },
    includeProps: true,
  });
  assert.equal(validateCapabilityArgs('mc.observe', { what: 'scan', radius: 24 }).radius, 24);
  const overLimitPositions = Array.from({ length: 129 }, (_, i) => ({ x: i, y: 64, z: 0 }));
  for (const bad of [
    { what: 'blocks' },
    { what: 'blocks', positions: [] },
    { what: 'blocks', positions: '1,64,0' },
    { what: 'blocks', positions: overLimitPositions },
    { what: 'blocks', positions: [{ x: 2, y: 64, z: 0 }, { x: 2, y: 64, z: 0 }] },
    { what: 'blocks', positions: [{ x: 2, y: 64.5, z: 0 }] },
    { what: 'blocks', positions: [{ x: 2, y: 64, z: 0, extra: 1 }] },
    { what: 'blocks', positions: [{ x: 2, y: 64, z: 0 }], radius: 4 },
    { what: 'blocks', positions: [{ x: 2, y: 64, z: 0 }], min: { x: 0, y: 64, z: 0 } },
    { what: 'box' },
    { what: 'box', min: { x: 2, y: 64, z: 0 }, max: { x: 1, y: 64, z: 0 } },
    { what: 'box', min: { x: 0, y: 0, z: 0 }, max: { x: 16, y: 16, z: 16 } },
    { what: 'box', min: { x: 0, y: 64, z: 0 }, max: { x: 1, y: 65, z: 1 }, radius: 4 },
    { what: 'state', radius: 4 },
    { what: 'state', includeProps: true },
    { what: 'scan', radius: 25 },
  ]) {
    assert.throws(() => validateCapabilityArgs('mc.observe', bad), { code: ERROR_CODES.BAD_ARGUMENT });
  }

  assert.deepEqual(validateCapabilityArgs('mc.find', {
    kind: 'blocks',
    names: ['#ores', 'ancient_debris'],
    radius: 96,
    limit: 128,
    yMin: -64,
    yMax: 32,
    props: { level: 0 },
    cluster: true,
  }), {
    kind: 'blocks',
    names: ['#ores', 'ancient_debris'],
    radius: 96,
    limit: 128,
    exposedOnly: false,
    useTable: true,
    yMin: -64,
    yMax: 32,
    props: { level: 0 },
    cluster: true,
  });
  assert.equal(validateCapabilityArgs('mc.find', { kind: 'entities', category: 'hostile', limit: 128 }).category, 'hostile');

  for (const bad of [
    {},
    { kind: 'blocks' },
    { kind: 'blocks', name: 'stone', names: ['stone'] },
    { kind: 'blocks', names: [] },
    { kind: 'blocks', names: ['#bad-tag'] },
    { kind: 'blocks', name: 'stone', radius: 0 },
    { kind: 'blocks', name: 'stone', radius: 97 },
    { kind: 'blocks', name: 'stone', yMin: 20, yMax: 10 },
    { kind: 'blocks', name: 'stone', props: {} },
    { kind: 'blocks', name: 'stone', category: 'hostile' },
    { kind: 'entities', limit: 129 },
    { kind: 'entities', names: ['zombie'] },
    { kind: 'entities', category: 'neutral' },
    { kind: 'entities', cluster: true },
  ]) {
    assert.throws(() => validateCapabilityArgs('mc.find', bad), { code: ERROR_CODES.BAD_ARGUMENT });
  }

  const heldUse = validateCapabilityArgs('mc.use', { via: 'held', gesture: 'hold', holdMs: 1800, autoApproach: true });
  assert.equal(heldUse.autoApproach, true);
  assert.equal(heldUse.posture, undefined);
  assert.equal(validateCapabilityArgs('mc.use', { via: 'block', aim: { pos: { x: 0, y: 64, z: 0 } } }).posture, undefined);
  assert.equal(validateCapabilityArgs('mc.use', { via: 'block', posture: 'stand', aim: { pos: { x: 0, y: 64, z: 0 } } }).posture, 'stand');
  assert.throws(() => validateCapabilityArgs('mc.use', { via: 'held', posture: null }), { code: ERROR_CODES.BAD_ARGUMENT });
  assert.throws(() => validateCapabilityArgs('mc.use', { via: 'held', posture: 'crouch' }), { code: ERROR_CODES.BAD_ARGUMENT });
  assert.throws(() => validateCapabilityArgs('mc.use', { via: 'block' }), { code: ERROR_CODES.BAD_ARGUMENT });
  assert.throws(() => validateCapabilityArgs('mc.use', { via: 'entity', aim: {} }), { code: ERROR_CODES.BAD_ARGUMENT });
  assert.throws(() => validateCapabilityArgs('mc.use', { via: 'block', gesture: 'hold', aim: { pos: { x: 0, y: 64, z: 0 } } }), { code: ERROR_CODES.BAD_ARGUMENT });

  assert.equal(validateCapabilityArgs('mc.window', { action: 'close' }).action, 'close');
  assert.throws(() => validateCapabilityArgs('mc.window', { action: 'click' }), { code: ERROR_CODES.BAD_ARGUMENT });
  assert.throws(() => validateCapabilityArgs('mc.window', { action: 'move', from: 10, to: 10 }), { code: ERROR_CODES.BAD_ARGUMENT });
  assert.throws(() => validateCapabilityArgs('mc.window', { action: 'craft' }), { code: ERROR_CODES.BAD_ARGUMENT });

  assert.deepEqual(validateCapabilityArgs('mc.say', { text: '  找到铁矿了  ' }), { text: '找到铁矿了' });
  for (const badSay of [
    {},
    { text: '' },
    { text: '   ' },
    { text: 123 },
    { text: 'a'.repeat(201) },
    { text: 'line1\nline2' },
    { text: 'line1\rline2' },
    { text: 'tab\ttext' },
    { text: '§cAdmin' },
    { text: '/tp @s 0 64 0' },
    { text: ' /give @s diamond 1' },
    { text: 'ok', extra: true },
  ]) {
    assert.throws(() => validateCapabilityArgs('mc.say', badSay), { code: ERROR_CODES.BAD_ARGUMENT }, JSON.stringify(badSay));
  }
});

test('mc.drop and mc.look accept valid targets/usernames and generated V5 domains stay aligned', () => {
  const player = 'Alex_2';
  assert.deepEqual(validateCapabilityArgs('mc.drop', { item: 'iron_ingot', toPlayer: player }), {
    item: 'iron_ingot',
    count: 1,
    toPlayer: player,
  });
  assert.deepEqual(
    validateCapabilityArgs('mc.drop', { item: 'diamond_pickaxe', toPlayer: 'Alex', allowKeepItem: true }),
    {
      item: 'diamond_pickaxe',
      count: 1,
      toPlayer: 'Alex',
      allowKeepItem: true,
    }
  );
  assert.deepEqual(
    validateCapabilityArgs('mc.drop', {
      auto: true,
      keepItems: ['cobblestone', 'minecraft:dirt'],
      avoidHeading: { x: 1, z: 0 },
    }),
    {
      auto: true,
      keepItems: ['cobblestone', 'dirt'],
      avoidHeading: { x: 1, z: 0 },
    }
  );
  for (const badKeep of ['cobblestone', [''], ['   '], [123]]) {
    assert.throws(
      () => validateCapabilityArgs('mc.drop', { auto: true, keepItems: badKeep }),
      { code: 'BAD_ARGUMENT' }
    );
  }
  for (const badHeading of [123, 'north', null, {}, { x: 0, z: 0 }, { x: 1 }, { x: 1, z: 0, y: 0 }, { x: Infinity, z: 0 }]) {
    assert.throws(
      () => validateCapabilityArgs('mc.drop', { auto: true, avoidHeading: badHeading }),
      { code: 'BAD_ARGUMENT' }
    );
  }
  for (const badAllow of ['yes', 1, null]) {
    assert.throws(
      () => validateCapabilityArgs('mc.drop', { item: 'diamond_pickaxe', toPlayer: 'Alex', allowKeepItem: badAllow }),
      { code: 'BAD_ARGUMENT' }
    );
  }
  for (const bad of ['', 'a-b', '@p', 'a b', 'a'.repeat(17), '玩家', 'Alex\n']) {
    assert.throws(() => validateCapabilityArgs('mc.drop', { item: 'iron_ingot', toPlayer: bad }), { code: 'BAD_ARGUMENT' });
  }
  for (const bad of [{ item: 'Iron' }, { item: '/give' }, { count: 0 }, { count: 65 }, { slot: 8 }, { slot: 45 }]) {
    assert.throws(() => validateCapabilityArgs('mc.drop', { item: 'iron_ingot', ...bad }), { code: 'BAD_ARGUMENT' });
  }
  assert.deepEqual(validateCapabilityArgs('mc.look', { entityId: 7 }), { entityId: 7 });
  assert.deepEqual(validateCapabilityArgs('mc.look', { yaw: 0 }), { yaw: 0 });
  assert.deepEqual(validateCapabilityArgs('mc.look', { pitch: -0.5 }), { pitch: -0.5 });
  for (const bad of [{}, { to: { x: 1, y: 64, z: 0 }, entityId: 7 }, { yaw: 0, entityId: 7 }]) {
    assert.throws(() => validateCapabilityArgs('mc.look', bad), { code: 'BAD_ARGUMENT' });
  }
  assert.equal(getCapability('mc.social.say'), null);
  for (const doc of ['sense.md', 'move.md', 'act.md', 'items.md']) assert.ok(API_DOC_FILES.includes(doc));
});

test('CommandPolicy enforces pure survival zero-command gate and say() safety', () => {
  let now = 1000;
  const policy = new CommandPolicy({ cheatShortcuts: false, sayMinIntervalMs: 500, clock: () => now });

  assert.equal(policy.validatePlainChat('  你好呀  '), '你好呀');
  assert.throws(
    () => policy.validatePlainChat('second too fast'),
    (err) => err.code === ERROR_CODES.LIMIT_EXCEEDED && err.retryable === true
  );
  now += 600;
  assert.throws(
    () => policy.validatePlainChat('/setblock 0 64 0 stone'),
    (err) => err.code === ERROR_CODES.POLICY_DENIED
  );
  assert.throws(
    () => policy.validatePlainChat('line1\n/tp @s 0 64 0'),
    (err) => err.code === ERROR_CODES.POLICY_DENIED
  );
  assert.throws(
    () => policy.authorizeTypedShortcut('locate_structure', { target: 'village' }),
    (err) => err.code === ERROR_CODES.CHEAT_DISABLED
  );
  assert.equal(policy.getAuditLog().length, 0);

  const shortcutPolicy = new CommandPolicy({ cheatShortcuts: true, clock: () => now });
  assert.equal(
    shortcutPolicy.authorizeTypedShortcut('blueprint_setblock', {
      x: 1,
      y: 64,
      z: -2,
      blockState: 'oak_planks',
    }),
    '/setblock 1 64 -2 oak_planks'
  );
  assert.equal(shortcutPolicy.getAuditLog().length, 1);
});

test('BlockWritePolicy prioritizes protected regions and blocks overwrites by default', () => {
  const bw = new BlockWritePolicy();
  bw.addAuthorizedZone({
    id: 'build-pad',
    worldProfile: 'local-1201',
    dimension: 'overworld',
    min: { x: 0, y: 64, z: 0 },
    max: { x: 10, y: 70, z: 10 },
    allowDig: false,
    allowPlace: true,
  });
  bw.addProtectedRegion({
    id: 'owner-house',
    worldProfile: 'local-1201',
    dimension: 'overworld',
    min: { x: 0, y: 64, z: 0 },
    max: { x: 3, y: 68, z: 3 },
  });

  assert.equal(
    bw.checkWrite({
      action: 'place',
      worldProfile: 'local-1201',
      dimension: 'overworld',
      pos: { x: 2, y: 65, z: 2 },
    }).code,
    ERROR_CODES.PROTECTED_REGION
  );

  assert.equal(
    bw.checkWrite({
      action: 'place',
      worldProfile: 'local-1201',
      dimension: 'overworld',
      pos: { x: 6, y: 65, z: 6 },
      isTargetEmpty: false,
    }).code,
    ERROR_CODES.POLICY_DENIED
  );

  assert.equal(
    bw.checkWrite({
      action: 'dig',
      worldProfile: 'local-1201',
      dimension: 'overworld',
      pos: { x: 6, y: 65, z: 6 },
    }).code,
    ERROR_CODES.POLICY_DENIED
  );

  assert.equal(
    bw.checkWrite({
      action: 'place',
      worldProfile: 'local-1201',
      dimension: 'overworld',
      pos: { x: 6, y: 65, z: 6 },
      isTargetEmpty: true,
    }).allowed,
    true
  );
});

test('OwnerRegistry requires explicit local binding and forbids chat config mutation', () => {
  const reg = new OwnerRegistry({ owners: ['Steve'], authMode: 'offline' });
  assert.equal(reg.isOwner({ name: 'steve' }), true);
  assert.equal(reg.isOwner({ name: 'RandomPlayer' }), false);
  assert.equal(reg.canMutateHostConfigFromChat(), false);
});

test('navigation guards reject fractional cells and defer to scoped dig/place authorization',()=>{
  const policy=new BlockWritePolicy({requireAuthorizedZones:true});
  const q={worldProfile:'local',dimension:'overworld',pos:{x:-1,y:64,z:0}};
  const box={...q,id:'pad',min:q.pos,max:q.pos};
  assert.equal(policy.isProtected(q),false);
  assert.throws(()=>policy.isProtected({...q,pos:{...q.pos,x:-.2}}),{code:ERROR_CODES.BAD_ARGUMENT});
  assert.equal(policy.canEditForNavigation({...q,action:'place'}).code,ERROR_CODES.POLICY_DENIED);
  policy.addAuthorizedZone({...box,allowPlace:true,allowDig:false});
  assert.deepEqual(policy.canEditForNavigation({...q,action:'place'}),{allowed:true});
  for (const args of [{action:'dig'},{action:'place',isTargetEmpty:false},{action:'place',dimension:'nether'}])
    assert.equal(policy.canEditForNavigation({...q,...args}).code,ERROR_CODES.POLICY_DENIED);
  policy.addProtectedRegion(box);
  assert.equal(policy.isProtected(q),true); assert.equal(policy.isProtected({...q,worldProfile:'other'}),false);
  for(const action of ['dig','place']) assert.equal(policy.canEditForNavigation({...q,action}).code,ERROR_CODES.PROTECTED_REGION);
});

test('eight tools fit the resident schema budget; generated references split 4 V5 domains, cover all 13 once, and make api-index.md self-contained', () => {
  assert.ok(Buffer.byteLength(JSON.stringify(MCP_TOOLS)) <= 5120);
  const schema = MCP_TOOLS.find((t) => t.name === 'get_events').inputSchema;
  assert.deepEqual(Object.keys(schema.properties).sort(), ['ack_final_seq', 'ack_job_id', 'after', 'full_state', 'limit', 'state_rev', 'wait_mode', 'wait_s']);
  assert.deepEqual(schema.properties.wait_mode.enum, ['attention']);
  const docs = renderApiDocFiles();
  assert.equal(API_DOC_FILES.length, 7);
  assert.deepEqual(Object.keys(docs).sort(), [...API_DOC_FILES].sort());
  const domainFiles = ['sense.md', 'move.md', 'act.md', 'items.md'];
  for (const expected of ['playbooks-index.md', 'api-index.md', 'api.md', ...domainFiles]) {
    assert.ok(API_DOC_FILES.includes(expected), `Missing ${expected} in API_DOC_FILES`);
  }
  assert.ok(Buffer.byteLength(docs['playbooks-index.md'], 'utf8') <= 4096);
  for (const pbId of PLAYBOOK_IDS) {
    assert.ok(docs['playbooks-index.md'].includes(`\`${pbId}\``), `Missing ${pbId} in playbooks-index.md`);
  }
  assert.ok(docs['playbooks-index.md'].includes('`400` writes + `1600` reads'));
  assert.ok(docs['playbooks-index.md'].includes('api-index.md'));
  assert.equal(docs['api.md'], renderApiDocs());
  const extractIds = (md) => Array.from(md.matchAll(/^### `(mc\.[^`]+)`/gm), (m) => m[1]);
  assert.equal(extractIds(docs['api.md']).length, 13);
  const expectedDomainCounts = { 'sense.md': 4, 'move.md': 3, 'act.md': 3, 'items.md': 3 };
  const allDomainIds = [];
  for (const file of domainFiles) {
    assert.ok(docs['api-index.md'].includes('](' + file + ')'));
    const fileIds = extractIds(docs[file]);
    assert.equal(fileIds.length, expectedDomainCounts[file]);
    allDomainIds.push(...fileIds);
  }
  assert.equal(new Set(allDomainIds).size, 13);
  assert.deepEqual([...allDomainIds].sort(), SCRIPT_CAPABILITIES.map((c) => c.id).sort());
  assert.ok(docs['api-index.md'].includes('[Full API reference (13)](api.md)'));
  assert.equal(extractIds(docs['api-index.md']).length, 13);
  for (const cap of SCRIPT_CAPABILITIES) {
    assert.ok(docs['api-index.md'].includes(cap.signature), `Missing signature ${cap.id} in api-index.md`);
  }
  for (const token of [
    'max `400` calls/script',
    'Snapshot', 'loadedChunkRadius', 'potionEffects',
    'BlocksResult', 'BoxResult', 'ScanAroundResult', 'WindowSnapshot', 'FindResult',
    'pos: { x, y, z }, distance',
    '#ores', 'portalFrame', '## MCP Tools', '## Error Codes',
  ]) {
    assert.ok(docs['api-index.md'].includes(token), `Missing self-contained section/token ${token} in api-index.md`);
  }
  assert.equal(docs['api-index.md'].includes('distance, x, y, z, properties?'), false);
});

test('committed reference files stay synchronized with renderApiDocFiles()', () => {
  const docs = renderApiDocFiles();
  for (const file of API_DOC_FILES) {
    assert.equal(readFileSync(new URL('../../plugin/skills/play-minecraft/references/' + file, import.meta.url), 'utf8').replace(/\r\n/g, '\n'), docs[file]);
  }
});

test('all-optional capabilities support zero-arg calls and getCapability guards prototype keys', () => {
  for (const id of ['mc.observe', 'mc.wait', 'mc.attack']) {
    const cap = getCapability(id);
    assert.ok(cap, `Expected capability ${id}`);
    assert.match(cap.signature, /\(opts\?: \{/);
    assert.deepEqual(validateCapabilityArgs(id), validateCapabilityArgs(id, {}));
    assert.throws(() => validateCapabilityArgs(id, null), { code: ERROR_CODES.BAD_ARGUMENT });
  }
  for (const protoKey of ['toString', 'constructor', '__proto__', 'valueOf']) {
    assert.equal(getCapability(protoKey), null);
  }
});

test('CommandPolicy rejects raw control chars/section sign before trim and blocks prototype shortcut keys', () => {
  let now = 5000;
  const policy = new CommandPolicy({ cheatShortcuts: true, sayMinIntervalMs: 500, clock: () => now });
  for (const badText of ['hello\n', 'hello\r', '\thello', 'hi\0', 'bad\x7fchar', '§cAdmin', '  \n  ']) {
    assert.throws(
      () => policy.validatePlainChat(badText),
      (err) => err.code === ERROR_CODES.POLICY_DENIED,
      `Expected POLICY_DENIED for ${JSON.stringify(badText)}`
    );
  }
  assert.equal(policy.validatePlainChat('  valid chat  '), 'valid chat');
  for (const key of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
    assert.throws(
      () => policy.authorizeTypedShortcut(key, {}),
      (err) => err.code === ERROR_CODES.POLICY_DENIED
    );
  }
});

test('BlockWritePolicy validates box coordinates/flags, permits any matching zone, and scopes dimensions', () => {
  const bw = new BlockWritePolicy({ requireAuthorizedZones: false });
  for (const badBox of [
    { id: 'nan', worldProfile: 'w', dimension: 'overworld', min: { x: NaN, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } },
    { id: 'inf', worldProfile: 'w', dimension: 'overworld', min: { x: 0, y: 0, z: 0 }, max: { x: Infinity, y: 1, z: 1 } },
    { id: 'float', worldProfile: 'w', dimension: 'overworld', min: { x: 0.5, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } },
  ]) {
    assert.throws(() => bw.addProtectedRegion(badBox), { code: ERROR_CODES.BAD_ARGUMENT });
    assert.throws(() => bw.addAuthorizedZone(badBox), { code: ERROR_CODES.BAD_ARGUMENT });
  }
  assert.throws(
    () => bw.addAuthorizedZone({
      id: 'bad-flag', worldProfile: 'w', dimension: 'overworld',
      min: { x: 0, y: 64, z: 0 }, max: { x: 2, y: 66, z: 2 }, allowDig: 'yes',
    }),
    { code: ERROR_CODES.BAD_ARGUMENT }
  );
  assert.throws(
    () => bw.addAuthorizedZone({
      id: 'bad-flag2', worldProfile: 'w', dimension: 'overworld',
      min: { x: 0, y: 64, z: 0 }, max: { x: 2, y: 66, z: 2 }, allowPlace: 1,
    }),
    { code: ERROR_CODES.BAD_ARGUMENT }
  );

  // Overlapping zones: first allows only place, second allows dig -> dig should succeed.
  bw.addAuthorizedZone({
    id: 'place-only', worldProfile: 'local', dimension: 'overworld',
    min: { x: 0, y: 64, z: 0 }, max: { x: 10, y: 70, z: 10 }, allowDig: false, allowPlace: true,
  });
  bw.addAuthorizedZone({
    id: 'dig-only', worldProfile: 'local', dimension: 'overworld',
    min: { x: 2, y: 64, z: 2 }, max: { x: 5, y: 68, z: 5 }, allowDig: true, allowPlace: false,
  });
  assert.equal(bw.checkWrite({ action: 'dig', worldProfile: 'local', dimension: 'overworld', pos: { x: 3, y: 65, z: 3 } }).allowed, true);
  assert.equal(bw.checkWrite({ action: 'place', worldProfile: 'local', dimension: 'overworld', pos: { x: 3, y: 65, z: 3 } }).allowed, true);
  assert.equal(bw.checkWrite({ action: 'replace', worldProfile: 'local', dimension: 'overworld', pos: { x: 3, y: 65, z: 3 } }).code, ERROR_CODES.POLICY_DENIED);
  assert.equal(bw.checkWrite({ action: 'place', worldProfile: 'local', dimension: 'overworld', pos: { x: 20, y: 65, z: 20 } }).code, ERROR_CODES.POLICY_DENIED);

  // Dimension without declared authorized zones remains unrestricted when requireAuthorizedZones=false.
  assert.equal(bw.checkWrite({ action: 'dig', worldProfile: 'local', dimension: 'the_nether', pos: { x: 100, y: 64, z: 100 } }).allowed, true);
  assert.equal(bw.checkWrite({ action: 'place', worldProfile: 'other', dimension: 'overworld', pos: { x: 100, y: 64, z: 100 } }).allowed, true);
});

test('OwnerRegistry normalizes UUID hyphens and distinguishes offline vs microsoft name matching', () => {
  const offline = new OwnerRegistry({
    owners: [{ name: 'Steve', uuid: '550E8400-E29B-41D4-A716-446655440000' }],
    authMode: 'offline',
  });
  assert.equal(offline.listOwners().length, 1);
  assert.equal(offline.listOwners()[0].uuid, '550e8400e29b41d4a716446655440000');
  assert.equal(offline.isOwner({ uuid: '550e8400e29b41d4a716446655440000' }), true);
  assert.equal(offline.isOwner({ uuid: '550E8400-e29b-41d4-a716-446655440000' }), true);
  assert.equal(offline.isOwner({ name: 'steve' }), true);
  assert.equal(offline.isOwner({ name: 'Steve', uuid: '11111111-1111-1111-1111-111111111111' }), true);

  const ms = new OwnerRegistry({
    owners: [
      { name: 'Steve', uuid: '550e8400-e29b-41d4-a716-446655440000' },
      'Alex',
    ],
    authMode: 'microsoft',
  });
  assert.equal(ms.isOwner({ uuid: '550e8400e29b41d4a716446655440000' }), true);
  assert.equal(ms.isOwner({ name: 'Steve' }), false);
  assert.equal(ms.isOwner({ name: 'Steve', uuid: '11111111-1111-1111-1111-111111111111' }), false);
  assert.equal(ms.isOwner({ name: 'alex' }), true);
});

test('entity-policy excludes neutral mobs by default and enforces vanilla MC 1.20.1 sweeping-edge AABB', () => {
  const neutralMobs = [
    'zombified_piglin', 'enderman', 'piglin', 'iron_golem', 'wolf',
    'bee', 'polar_bear', 'panda', 'llama', 'trader_llama', 'dolphin', 'goat',
  ];
  const defs = {
    enderman: { name: 'enderman', type: 'hostile', category: 'Hostile mobs' },
    piglin: { name: 'piglin', type: 'hostile', category: 'Hostile mobs' },
    zombified_piglin: { name: 'zombified_piglin', type: 'hostile', category: 'Hostile mobs' },
    zombie: { name: 'zombie', type: 'hostile', category: 'Hostile mobs' },
  };
  for (const name of neutralMobs) {
    assert.equal(isHostileEntity({ name, type: 'hostile', kind: 'Hostile mobs' }), false, `${name} default false`);
    assert.equal(isHostileEntity({ name, type: 'hostile' }, defs), false, `${name} defs false`);
    assert.equal(isHostileEntity({ name, hostile: true }), true, `${name} hostile:true`);
  }
  assert.equal(isHostileEntity({ name: 'zombie' }, defs), true);
  assert.equal(isHostileEntity({ type: 'player', name: 'player', hostile: true }), false);

  const attackerPos = { x: 0, y: 64, z: 0 };
  const targetPos = { x: 2.5, y: 64, z: 0 };
  // Player at (1.8, 64, 1.8) is outside 1.6 sphere (1.93) and 1.0 corridor (1.8),
  // within attacker reach (< 3.0, dist=2.55), and intersects inflated target AABB.
  const diagonalPlayer = { id: 9, type: 'player', name: 'player', pos: { x: 1.8, y: 64, z: 1.8 } };
  assert.deepEqual(
    canSweepSafely({ attackerPos, targetPos, entities: [diagonalPlayer] }),
    { safe: false, nearbyPlayerIds: [9] }
  );

  // Wide target (e.g. ravager width 2.0) expands sweep AABB to catch player at z=2.3 within reach (<3.0).
  const wideEdgePlayer = { id: 10, type: 'player', name: 'player', pos: { x: 1.5, y: 64, z: 2.3 } };
  assert.equal(canSweepSafely({ attackerPos, targetPos, entities: [wideEdgePlayer] }).safe, true);
  assert.deepEqual(
    canSweepSafely({ attackerPos, targetPos, target: { width: 2.0, height: 2.2 }, entities: [wideEdgePlayer] }),
    { safe: false, nearbyPlayerIds: [10] }
  );

  // Player >= 3.0 from attacker does not trigger vanilla AABB sweep check when outside sphere/corridor.
  const outOfReachPlayer = { id: 11, type: 'player', name: 'player', pos: { x: 2.5, y: 64, z: 1.8 } };
  assert.equal(canSweepSafely({ attackerPos, targetPos, entities: [outOfReachPlayer] }).safe, true);
});

test('run_script exposes exclusive playbook, code and pipeline inputs within the 5120B V6 MCP_TOOLS budget', () => {
  assert.ok(Buffer.byteLength(JSON.stringify(MCP_TOOLS)) <= 5120);
  const runScript = MCP_TOOLS.find((t) => t.name === 'run_script');
  assert.deepEqual(runScript.inputSchema.required, ['request_id']);
  assert.deepEqual(
    Object.keys(runScript.inputSchema.properties).sort(),
    ['code', 'full_state', 'intent', 'params', 'pipeline', 'playbook', 'processed_after', 'queue', 'reason', 'request_id', 'state_rev', 'version']
  );
  assert.deepEqual(runScript.inputSchema.oneOf.map(({ required }) => required), [['playbook'], ['code'], ['pipeline'], ['queue']]);
  assert.deepEqual(runScript.inputSchema.properties.pipeline.properties.op.enum, ['start', 'append', 'revise', 'resume']);
  assert.equal(runScript.inputSchema.properties.playbook.type, 'string');
  assert.deepEqual(runScript.inputSchema.properties.playbook.enum, PLAYBOOK_IDS);
  assert.equal(runScript.inputSchema.properties.params.type, 'object');
  assert.equal(runScript.inputSchema.properties.params.additionalProperties, true);
  assert.equal(runScript.inputSchema.properties.version.type, 'integer');
  assert.equal(runScript.inputSchema.properties.version.minimum, 1);
  assert.equal(runScript.inputSchema.properties.version.default, 1);
  assert.equal(runScript.inputSchema.properties.code.type, 'string');
  assert.equal(runScript.inputSchema.properties.code.minLength, 1);
  assert.equal(runScript.inputSchema.properties.processed_after.type, 'integer');
  assert.equal(runScript.inputSchema.properties.processed_after.minimum, 0);
  assert.equal(runScript.inputSchema.properties.state_rev.type, 'integer');
  assert.equal(runScript.inputSchema.properties.state_rev.minimum, 0);
  assert.equal(runScript.inputSchema.properties.full_state.type, 'boolean');
  assert.equal(runScript.inputSchema.properties.full_state.default, false);
});

test('installPlugin preserves GEMINI_OVO_DESKTOP_COMPACT, template env vars, and prunes stale V4 reference docs', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-ovo-install-env-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, 'plugin');
  const refsDir = join(target, 'skills/play-minecraft/references');
  mkdirSync(refsDir, { recursive: true });
  writeFileSync(join(refsDir, 'build.md'), '# stale V4 build doc\n', 'utf8');
  writeFileSync(join(refsDir, 'combat.md'), '# stale V4 combat doc\n', 'utf8');
  writeFileSync(join(refsDir, 'furnace.md'), '# stale V4 furnace doc\n', 'utf8');
  writeFileSync(join(refsDir, 'my-survival-notes.md'), '# custom survival notes\n', 'utf8');

  await installPlugin({ target, createProfiles: false });
  assert.equal(existsSync(join(refsDir, 'build.md')), false);
  assert.equal(existsSync(join(refsDir, 'combat.md')), false);
  assert.equal(existsSync(join(refsDir, 'furnace.md')), false);
  assert.equal(existsSync(join(refsDir, 'my-survival-notes.md')), true);
  assert.equal(readFileSync(join(refsDir, 'my-survival-notes.md'), 'utf8'), '# custom survival notes\n');
  assert.equal(existsSync(join(refsDir, 'companion.md')), true);
  for (const docFile of API_DOC_FILES) {
    assert.equal(existsSync(join(refsDir, docFile)), true);
  }
  assert.equal(readFileSync(join(refsDir, 'companion.md'), 'utf8'),
    readFileSync(new URL('../../plugin/skills/play-minecraft/references/companion.md', import.meta.url), 'utf8'));
  const installedMcp = JSON.parse(readFileSync(join(target, 'mcp_config.json'), 'utf8'));
  assert.equal(installedMcp.mcpServers['gemini-ovo'].env.GEMINI_OVO_DESKTOP_COMPACT, '1');
  assert.equal(installedMcp.mcpServers['gemini-ovo'].env.GEMINI_OVO_DAEMON_HOST, '127.0.0.1');
  assert.equal(installedMcp.mcpServers['gemini-ovo'].env.GEMINI_OVO_DAEMON_PORT, '38471');
});

test('mc.attack validates V5 melee options, defaults, rejections, and player targets', () => {
  assert.deepEqual(validateCapabilityArgs('mc.attack', {}), {
    radius: 12,
    maxHits: 4,
    timeoutMs: 15000,
  });

  const valid = validateCapabilityArgs('mc.attack', {
    entityId: 7,
    target: 'zombie',
    radius: 16,
    maxHits: 8,
    timeoutMs: 10000,
  });
  assert.deepEqual(valid, {
    entityId: 7,
    target: 'zombie',
    radius: 16,
    maxHits: 8,
    timeoutMs: 10000,
  });

  for (const bad of [
    { entityId: 0 },
    { radius: 0 },
    { radius: 33 },
    { maxHits: 0 },
    { maxHits: 13 },
    { timeoutMs: 500 },
    { unknownFlag: true },
  ]) {
    assert.throws(() => validateCapabilityArgs('mc.attack', bad), { code: ERROR_CODES.BAD_ARGUMENT }, JSON.stringify(bad));
  }

  for (const playerTarget of ['player', 'minecraft:player', ' player ']) {
    assert.throws(
      () => validateCapabilityArgs('mc.attack', { target: playerTarget }),
      { code: ERROR_CODES.POLICY_DENIED },
      playerTarget
    );
  }
});

test('V5 mc.move, mc.use, mc.equip, mc.dig, mc.look, mc.control, and BlockWritePolicy.checkUse enforce strict policy & validation', () => {
  const nearMove = validateCapabilityArgs('mc.move', { near: { x: 1, y: 64, z: 0 } });
  assert.equal(nearMove.range, 3);
  assert.equal(nearMove.maxBreak, 16);
  assert.equal(nearMove.maxPlace, 16);
  const toMove = validateCapabilityArgs('mc.move', { to: { x: 1, y: 64, z: 0 } });
  assert.equal(toMove.range, 1.5);
  const wildMove = validateCapabilityArgs('mc.move', {
    to: { x: 10, y: 64, z: 0 },
    maxBreak: 32,
    maxPlace: 32,
    allowParkour: true,
    allowLongParkour: true,
    allowBridge: true,
    allowPillar: true,
  });
  assert.equal(wildMove.maxBreak, 32);
  assert.equal(wildMove.allowBridge, true);
  assert.equal(wildMove.allowPillar, true);
  const leashedMove = validateCapabilityArgs('mc.move', {
    to: { x: 10, y: 64, z: 0 },
    leash: { pos: { x: 0, y: 64, z: 0 }, radius: 16 },
  });
  assert.deepEqual(leashedMove.leash, { pos: { x: 0, y: 64, z: 0 }, radius: 16 });
  assert.equal(
    validateCapabilityArgs('mc.move', { to: { x: 1, y: 64, z: 0 }, leash: { pos: { x: 0, y: 64, z: 0 }, radius: 0.5 } }).leash.radius,
    0.5
  );
  assert.equal(
    validateCapabilityArgs('mc.move', { to: { x: 1, y: 64, z: 0 }, leash: { pos: { x: 0, y: 64, z: 0 }, radius: 256 } }).leash.radius,
    256
  );
  for (const badMove of [
    { to: { x: 1, y: 64, z: 0 }, maxBreak: 33 },
    { to: { x: 1, y: 64, z: 0 }, maxPlace: 33 },
    { to: { x: 1, y: 64, z: 0 }, route: 'safe', allowBridge: true },
    { to: { x: 1, y: 64, z: 0 }, route: 'safe', allowPillar: true },
    { to: { x: 1, y: 64, z: 0 }, leash: null },
    { to: { x: 1, y: 64, z: 0 }, leash: 16 },
    { to: { x: 1, y: 64, z: 0 }, leash: { pos: { x: 0, y: 64, z: 0 } } },
    { to: { x: 1, y: 64, z: 0 }, leash: { radius: 8 } },
    { to: { x: 1, y: 64, z: 0 }, leash: { pos: { x: 0, y: 64, z: 0 }, radius: 0.4 } },
    { to: { x: 1, y: 64, z: 0 }, leash: { pos: { x: 0, y: 64, z: 0 }, radius: 256.1 } },
    { to: { x: 1, y: 64, z: 0 }, leash: { pos: { x: 0, y: 64, z: 0 }, radius: NaN } },
    { to: { x: 1, y: 64, z: 0 }, leash: { pos: { x: 30_000_001, y: 64, z: 0 }, radius: 8 } },
    { to: { x: 1, y: 64, z: 0 }, leash: { pos: { x: 0, y: 64, z: 0 }, radius: 8, extra: true } },
  ]) {
    assert.throws(() => validateCapabilityArgs('mc.move', badMove), { code: ERROR_CODES.BAD_ARGUMENT });
  }

  const frame = Array.from({ length: 14 }, (_, i) => ({ x: i, y: 64, z: 0 }));
  const portalUse = validateCapabilityArgs('mc.use', {
    via: 'block',
    held: 'flint_and_steel',
    posture: 'sneak',
    aim: { pos: { x: 1, y: 64, z: 0 }, normal: { x: 0, y: 1, z: 0 } },
    want: { portalFrame: frame, props: { lit: true }, window: false },
  });
  assert.equal(portalUse.posture, 'sneak');
  assert.equal(portalUse.want.portalFrame.length, 14);

  assert.deepEqual(validateCapabilityArgs('mc.equip', { slot: 36, destination: 'hand' }), {
    slot: 36,
    destination: 'hand',
  });
  assert.deepEqual(validateCapabilityArgs('mc.equip', { item: 'shield', destination: 'offhand' }), {
    item: 'shield',
    destination: 'off-hand',
  });
  assert.throws(() => validateCapabilityArgs('mc.equip', {}), { code: ERROR_CODES.BAD_ARGUMENT });
  assert.throws(() => validateCapabilityArgs('mc.equip', { slot: 46 }), { code: ERROR_CODES.BAD_ARGUMENT });

  assert.deepEqual(validateCapabilityArgs('mc.dig', { pos: { x: 1, y: 64, z: 0 }, collect: true, autoApproach: false }), {
    pos: { x: 1, y: 64, z: 0 },
    requireDrops: false,
    collect: true,
    autoApproach: false,
    timeoutMs: 30000,
  });
  assert.throws(() => validateCapabilityArgs('mc.dig', { pos: { x: 1, y: 64, z: 0 }, collect: 'yes' }), { code: ERROR_CODES.BAD_ARGUMENT });
  assert.throws(() => validateCapabilityArgs('mc.dig', { pos: { x: 1, y: 64, z: 0 }, autoApproach: 1 }), { code: ERROR_CODES.BAD_ARGUMENT });

  assert.deepEqual(validateCapabilityArgs('mc.look', { to: { x: 1, y: 65, z: 0 }, instant: false }), {
    to: { x: 1, y: 65, z: 0 },
    instant: false,
  });
  assert.throws(() => validateCapabilityArgs('mc.look', { to: { x: 1, y: 65, z: 0 }, instant: 'no' }), { code: ERROR_CODES.BAD_ARGUMENT });

  assert.deepEqual(validateCapabilityArgs('mc.control', { action: 'sneak' }), {
    action: 'sneak',
    active: true,
    durationMs: 250,
  });

  // BlockWritePolicy.checkUse / assertUse keeps protected core + buffer strictly rejected
  const bw = new BlockWritePolicy();
  bw.addProtectedRegion({ id: 'home', worldProfile: 'local', dimension: 'overworld', min: { x: 5, y: 64, z: 5 }, max: { x: 5, y: 64, z: 5 } });
  assert.equal(bw.checkUse({ worldProfile: 'local', dimension: 'overworld', pos: { x: 5, y: 64, z: 5 } }).code, ERROR_CODES.PROTECTED_REGION);
  assert.equal(bw.checkUse({ worldProfile: 'local', dimension: 'overworld', pos: { x: 4, y: 64, z: 5 }, bufferRadius: 1 }).code, ERROR_CODES.PROTECTED_REGION);
  assert.throws(() => bw.assertUse({ worldProfile: 'local', dimension: 'overworld', pos: { x: 5, y: 64, z: 5 } }), { code: ERROR_CODES.PROTECTED_REGION });
  assert.equal(bw.checkUse({ worldProfile: 'local', dimension: 'overworld', pos: { x: 2, y: 64, z: 2 } }).allowed, true);
});

test('removed V4 capabilities are strictly rejected from the script whitelist', () => {
  for (const legacyId of [
    'mc.harvest.logs',
    'mc.harvest.vein',
    'mc.make.craftTree',
    'mc.furnace.start',
    'mc.furnace.collect',
    'mc.build.shelter',
    'mc.inventory.manage',
    'mc.storage.transfer',
    'mc.move.to',
    'mc.place',
    'mc.gather',
  ]) {
    assert.equal(getCapability(legacyId), null);
    assert.throws(() => validateCapabilityArgs(legacyId, {}), { code: ERROR_CODES.API_UNKNOWN });
  }
});

test('assertPoint enforces [-30000000, 30000000] world coordinate bounds while permitting high flying Y', () => {
  assert.deepEqual(validateCapabilityArgs('mc.find', {
    kind: 'blocks',
    name: 'stone',
    origin: { x: 30_000_000, y: 2048, z: -30_000_000 },
  }).origin, { x: 30_000_000, y: 2048, z: -30_000_000 });
  assert.equal(validateCapabilityArgs('mc.move', { to: { x: 0, y: -128, z: 0 } }).to.y, -128);
  assert.equal(validateCapabilityArgs('mc.look', { to: { x: 0, y: 2048, z: 0 } }).to.y, 2048);

  for (const badPoint of [
    { x: 1e16, y: 64, z: 0 },
    { x: -1e16, y: 64, z: 0 },
    { x: 0, y: 1e16, z: 0 },
    { x: 0, y: 64, z: 1e16 },
    { x: 30_000_001, y: 64, z: 0 },
    { x: 0, y: -30_000_001, z: 0 },
    { x: 0, y: 64, z: -30_000_001 },
  ]) {
    assert.throws(
      () => validateCapabilityArgs('mc.find', { kind: 'blocks', name: 'stone', origin: badPoint }),
      { code: ERROR_CODES.BAD_ARGUMENT },
      JSON.stringify(badPoint)
    );
    assert.throws(
      () => validateCapabilityArgs('mc.move', { to: badPoint }),
      { code: ERROR_CODES.BAD_ARGUMENT },
      JSON.stringify(badPoint)
    );
    assert.throws(
      () => validateCapabilityArgs('mc.look', { to: badPoint }),
      { code: ERROR_CODES.BAD_ARGUMENT },
      JSON.stringify(badPoint)
    );
    assert.throws(
      () => validateCapabilityArgs('mc.use', { via: 'held', aim: { point: badPoint } }),
      { code: ERROR_CODES.BAD_ARGUMENT },
      JSON.stringify(badPoint)
    );
  }
});

test('M3-A LIMITS, PLAYBOOK_CATALOG, and getPlaybookSpec expose split budgets and 8 frozen descriptors', () => {
  assert.equal(LIMITS.RUN_SCRIPT_MAX_API_CALLS, 400);
  assert.equal(LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_WRITE_CALLS, 400);
  assert.equal(LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_READ_CALLS, 1600);

  assert.deepEqual(PLAYBOOK_IDS, ['survey', 'gather', 'travel', 'transfer', 'sustain', 'produce', 'place', 'tend']);
  assert.equal(PLAYBOOK_CATALOG.length, 8);
  assert.equal(Object.isFrozen(PLAYBOOK_CATALOG), true);
  assert.deepEqual(PLAYBOOK_CATALOG.map((p) => p.id), [...PLAYBOOK_IDS]);

  for (const spec of PLAYBOOK_CATALOG) {
    assert.equal(Object.isFrozen(spec), true);
    assert.equal(Object.isFrozen(spec.paramsSchema), true);
    assert.equal(Object.isFrozen(spec.defaults), true);
    assert.equal(spec.version, 1);
    assert.equal(typeof spec.summary, 'string');
    assert.equal(typeof spec.returns, 'string');
    assert.ok(spec.example && spec.example.playbook === spec.id);
    assert.equal(getPlaybookSpec(spec.id), spec);
  }

  for (const badId of ['unknown', '', '__proto__', 'constructor', 'toString', null, 123]) {
    assert.equal(getPlaybookSpec(badId), null);
  }
});

test('normalizeRunScriptInvocation validates code vs playbook modes, optional version, canonical keyParts, and all 8 playbooks', () => {
  for (const badCall of [
    null,
    undefined,
    [],
    'survey',
    {},
    { request_id: 'r1' },
    { code: '' },
    { code: '   ' },
    { code: 123 },
    { code: 'return 1', playbook: 'survey' },
    { code: 'return 1', params: {} },
    { code: 'return 1', version: 1 },
    { playbook: 'unknown' },
    { playbook: '__proto__' },
    { playbook: 'survey', version: 2 },
    { playbook: 'survey', version: 0 },
    { playbook: 'survey', version: '1' },
    { playbook: 'survey', version: null },
    { playbook: 'survey', params: null },
    { playbook: 'survey', params: [] },
    { playbook: 'survey', params: { unknownKey: 1 } },
  ]) {
    assert.throws(
      () => normalizeRunScriptInvocation(badCall),
      { code: ERROR_CODES.BAD_ARGUMENT },
      JSON.stringify(badCall)
    );
  }

  assert.deepEqual(normalizeRunScriptInvocation({ code: 'return 42' }), {
    mode: 'code',
    code: 'return 42',
    keyParts: ['code', 'return 42'],
  });

  // Optional version defaults to 1 and yields identical canonical keyParts regardless of key order.
  const a = normalizeRunScriptInvocation({
    playbook: 'produce',
    params: { count: 4, item: 'minecraft:torch' },
  });
  const b = normalizeRunScriptInvocation({
    playbook: 'produce',
    version: 1,
    params: { useTable: true, item: 'torch', method: 'auto', count: 4 },
  });
  assert.deepEqual(a, b);
  assert.deepEqual(a, {
    mode: 'playbook',
    playbook: 'produce',
    version: 1,
    params: { count: 4, item: 'torch', method: 'auto', useTable: true },
    keyParts: ['playbook', 'produce', 1, '{"count":4,"item":"torch","method":"auto","useTable":true}'],
  });

  // 1. survey
  assert.deepEqual(normalizeRunScriptInvocation({ playbook: 'survey' }).params, { radius: 48 });
  assert.deepEqual(
    normalizeRunScriptInvocation({
      playbook: 'survey',
      params: { targets: ['#ores', 'coal_ore'], radius: 32, yMin: -64, yMax: 16, cluster: true, avoidHazards: true },
    }).params,
    { avoidHazards: true, cluster: true, radius: 32, targets: ['#ores', 'coal_ore'], yMax: 16, yMin: -64 }
  );
  assert.throws(() => normalizeRunScriptInvocation({ playbook: 'survey', params: { radius: 97 } }), { code: ERROR_CODES.BAD_ARGUMENT });
  assert.throws(() => normalizeRunScriptInvocation({ playbook: 'survey', params: { yMin: 10, yMax: 0 } }), { code: ERROR_CODES.BAD_ARGUMENT });

  // 2. gather
  assert.throws(() => normalizeRunScriptInvocation({ playbook: 'gather' }), { code: ERROR_CODES.BAD_ARGUMENT });
  assert.throws(() => normalizeRunScriptInvocation({ playbook: 'gather', params: { item: 'oak_log', items: ['#logs'] } }), { code: ERROR_CODES.BAD_ARGUMENT });
  assert.throws(() => normalizeRunScriptInvocation({ playbook: 'gather', params: { item: 'oak_log', target: 8, net_gain: 8 } }), { code: ERROR_CODES.BAD_ARGUMENT });
  assert.deepEqual(
    normalizeRunScriptInvocation({ playbook: 'gather', params: { item: 'oak_log' } }).params,
    { collectDrops: true, item: 'oak_log', net_gain: 16, radius: 48 }
  );
  assert.deepEqual(
    normalizeRunScriptInvocation({ playbook: 'gather', params: { item: 'oak_log', target: 8 } }).params,
    { collectDrops: true, item: 'oak_log', radius: 48, target: 8 }
  );
  assert.deepEqual(
    normalizeRunScriptInvocation({
      playbook: 'gather',
      params: { items: ['#ores', 'iron_ore'], net_gain: 12, anchor: { x: 1, y: 64, z: 2 }, maxBreakBudget: 64 },
    }).params,
    { anchor: { x: 1, y: 64, z: 2 }, collectDrops: true, items: ['#ores', 'iron_ore'], maxBreakBudget: 64, net_gain: 12, radius: 48 }
  );

  // 3. travel
  assert.throws(() => normalizeRunScriptInvocation({ playbook: 'travel' }), { code: ERROR_CODES.BAD_ARGUMENT });
  assert.throws(() => normalizeRunScriptInvocation({ playbook: 'travel', params: { to: { x: 0, y: 64, z: 0 }, near: { x: 1, y: 64, z: 1 } } }), { code: ERROR_CODES.BAD_ARGUMENT });
  assert.deepEqual(
    normalizeRunScriptInvocation({
      playbook: 'travel',
      params: { entityId: 7, anchor: { x: 0, y: 64, z: 0 }, follow: true, leash: 16, route: 'safe' },
    }).params,
    { anchor: { x: 0, y: 64, z: 0 }, entityId: 7, follow: true, leash: 16, range: 2, route: 'safe' }
  );

  // 4. transfer
  assert.throws(() => normalizeRunScriptInvocation({ playbook: 'transfer' }), { code: ERROR_CODES.BAD_ARGUMENT });
  assert.throws(() => normalizeRunScriptInvocation({ playbook: 'transfer', params: { mode: 'give' } }), { code: ERROR_CODES.BAD_ARGUMENT });
  assert.deepEqual(
    normalizeRunScriptInvocation({
      playbook: 'transfer',
      params: {
        mode: 'give',
        toPlayer: 'Steve',
        items: ['iron_ingot', { item: 'torch', count: 16 }],
        keepItems: ['diamond_pickaxe'],
        avoidHeading: { x: 1, z: 0 },
      },
    }).params,
    {
      avoidHeading: { x: 1, z: 0 },
      items: ['iron_ingot', { count: 16, item: 'torch' }],
      keepItems: ['diamond_pickaxe'],
      minEmptySlots: 4,
      mode: 'give',
      toPlayer: 'Steve',
    }
  );
  const yawZeroInv = normalizeRunScriptInvocation({
    playbook: 'transfer',
    params: { mode: 'make_room', avoidHeading: 0 },
  });
  assert.deepEqual(yawZeroInv.params.avoidHeading, { x: 0, z: -1 });
  assert.equal(Object.is(yawZeroInv.params.avoidHeading.x, 0), true);
  assert.deepEqual(
    validateCapabilityArgs('mc.drop', { auto: true, stepAway: true, avoidHeading: yawZeroInv.params.avoidHeading }).avoidHeading,
    { x: 0, z: -1 }
  );

  const yawObjInv = normalizeRunScriptInvocation({
    playbook: 'transfer',
    params: { mode: 'make_room', avoidHeading: { yaw: 0 } },
  });
  assert.deepEqual(yawObjInv.params.avoidHeading, { x: 0, z: -1 });
  assert.deepEqual(
    validateCapabilityArgs('mc.drop', { auto: true, stepAway: true, avoidHeading: yawObjInv.params.avoidHeading }).avoidHeading,
    { x: 0, z: -1 }
  );

  const dxDzInv = normalizeRunScriptInvocation({
    playbook: 'transfer',
    params: { mode: 'make_room', avoidHeading: { dx: 1, dz: -0 } },
  });
  assert.deepEqual(dxDzInv.params.avoidHeading, { x: 1, z: 0 });
  assert.equal(Object.is(dxDzInv.params.avoidHeading.z, 0), true);
  assert.deepEqual(
    validateCapabilityArgs('mc.drop', { auto: true, stepAway: true, avoidHeading: dxDzInv.params.avoidHeading }).avoidHeading,
    { x: 1, z: 0 }
  );

  for (const badHeading of [
    NaN,
    Infinity,
    { yaw: NaN },
    { yaw: 0, x: 1, z: 0 },
    { yaw: 0, dx: 1, dz: 0 },
    { x: 1, dz: 0 },
    { x: 1, z: 0, y: 0 },
    { x: 0, z: 0 },
    { dx: 1e-7, dz: 0 },
    {},
    { unknown: 1 },
  ]) {
    assert.throws(
      () => normalizeRunScriptInvocation({ playbook: 'transfer', params: { mode: 'make_room', avoidHeading: badHeading } }),
      { code: ERROR_CODES.BAD_ARGUMENT },
      JSON.stringify(badHeading)
    );
  }

  // 5. sustain
  assert.deepEqual(normalizeRunScriptInvocation({ playbook: 'sustain' }).params, {
    chestSearchRadius: 16,
    maxChestPeeks: 3,
    minFood: 14,
    minHealth: 12,
  });
  assert.deepEqual(
    normalizeRunScriptInvocation({
      playbook: 'sustain',
      params: { needs: ['food', 'tool', 'torch'], toolItem: 'iron_pickaxe', craftBudget: ['iron_ingot', 'oak_planks'], torchMin: 16 },
    }).params,
    {
      chestSearchRadius: 16,
      craftBudget: ['iron_ingot', 'oak_planks'],
      maxChestPeeks: 3,
      minFood: 14,
      minHealth: 12,
      needs: ['food', 'tool', 'torch'],
      toolItem: 'iron_pickaxe',
      torchMin: 16,
    }
  );

  // 6. produce
  assert.throws(() => normalizeRunScriptInvocation({ playbook: 'produce' }), { code: ERROR_CODES.BAD_ARGUMENT });

  // 7. place
  assert.throws(() => normalizeRunScriptInvocation({ playbook: 'place' }), { code: ERROR_CODES.BAD_ARGUMENT });
  assert.throws(() => normalizeRunScriptInvocation({ playbook: 'place', params: { block: 'stone', cells: [] } }), { code: ERROR_CODES.BAD_ARGUMENT });
  assert.deepEqual(
    normalizeRunScriptInvocation({
      playbook: 'place',
      params: {
        block: 'flint_and_steel',
        mode: 'ignite',
        clearBeforePlace: false,
        cells: [{ pos: { x: 0, y: 64, z: 0 }, normal: { x: 0, y: 1, z: 0 }, want: { block: 'fire' } }],
      },
    }).params,
    {
      block: 'flint_and_steel',
      cells: [{ normal: { x: 0, y: 1, z: 0 }, pos: { x: 0, y: 64, z: 0 }, want: { block: 'fire' } }],
      clearBeforePlace: false,
      mode: 'ignite',
    }
  );

  // 8. tend
  assert.deepEqual(normalizeRunScriptInvocation({ playbook: 'tend' }).params, { action: 'harvest', radius: 12 });
  assert.throws(() => normalizeRunScriptInvocation({ playbook: 'tend', params: { target: 'wheat', targets: ['carrots'] } }), { code: ERROR_CODES.BAD_ARGUMENT });
  assert.deepEqual(
    normalizeRunScriptInvocation({
      playbook: 'tend',
      params: { target: 'wheat', action: 'replant', replantItem: 'wheat_seeds', limit: 32 },
    }).params,
    { action: 'replant', limit: 32, radius: 12, replantItem: 'wheat_seeds', target: 'wheat' }
  );
});

test('plugin AGENTS.md stays <= 4096 bytes without frontmatter and documents progressive loading', () => {
  const agentsPath = new URL('../../plugin/rules/AGENTS.md', import.meta.url);
  const text = readFileSync(agentsPath, 'utf8');
  assert.equal(text.startsWith('---'), false);
  assert.ok(Buffer.byteLength(text, 'utf8') <= 4096);
  assert.ok(text.includes('playbooks-index.md'));
  assert.ok(text.includes('api-index.md'));
});

test('Wave 1A protocol limits, mc.observe containers, and mc.find #beds contract', () => {
  assert.equal(LIMITS.RETURNED_MAX_CHARS, 32_768);
  assert.equal(LIMITS.RETURNED_INLINE_MAX_CHARS, 2_400);

  assert.deepEqual(validateCapabilityArgs('mc.observe', { what: 'containers' }), { what: 'containers' });
  assert.deepEqual(validateCapabilityArgs('mc.observe', { what: 'containers', radius: 1 }), { what: 'containers', radius: 1 });
  assert.deepEqual(validateCapabilityArgs('mc.observe', { what: 'containers', radius: 64 }), { what: 'containers', radius: 64 });
  for (const badContainers of [
    { what: 'containers', radius: 0 },
    { what: 'containers', radius: -1 },
    { what: 'containers', radius: 65 },
    { what: 'containers', radius: 1.5 },
    { what: 'containers', radius: NaN },
    { what: 'containers', positions: [{ x: 0, y: 64, z: 0 }] },
    { what: 'containers', includeProps: true },
  ]) {
    assert.throws(() => validateCapabilityArgs('mc.observe', badContainers), { code: ERROR_CODES.BAD_ARGUMENT });
  }

  assert.deepEqual(validateCapabilityArgs('mc.find', { kind: 'blocks', name: '#beds' }), {
    kind: 'blocks',
    name: '#beds',
    radius: 24,
    limit: 16,
    exposedOnly: false,
    useTable: true,
  });
  const findNameParam = getCapability('mc.find').params.find((p) => p.name === 'name');
  assert.match(findNameParam.description, /#beds/);
});

test('Wave 1A item-catalog exposes pure ESM 1.20.1 survival tables and strict resource matching', () => {
  const src = readFileSync(new URL('../../dist/contracts/item-catalog.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /\bimport\b|\brequire\s*\(/);

  assert.equal(ALL_BED_BLOCKS.length, 16);
  assert.ok(ALL_BED_BLOCKS.includes('white_bed'));
  assert.ok(ALL_BED_BLOCKS.includes('black_bed'));

  assert.equal(PICKAXE_TIERS.wooden_pickaxe, 1);
  assert.equal(PICKAXE_TIERS.golden_pickaxe, 1);
  assert.equal(PICKAXE_TIERS.stone_pickaxe, 2);
  assert.equal(PICKAXE_TIERS.iron_pickaxe, 3);
  assert.equal(PICKAXE_TIERS.diamond_pickaxe, 4);
  assert.equal(PICKAXE_TIERS.netherite_pickaxe, 5);
  assert.deepEqual(TIER_TO_PICKAXE, {
    1: 'wooden_pickaxe',
    2: 'stone_pickaxe',
    3: 'iron_pickaxe',
    4: 'diamond_pickaxe',
    5: 'netherite_pickaxe',
  });
  assert.equal(BLOCK_REQUIRED_TIER.coal_ore, 1);
  assert.equal(BLOCK_REQUIRED_TIER.iron_ore, 2);
  assert.equal(BLOCK_REQUIRED_TIER.raw_iron_block, 2);
  assert.equal(BLOCK_REQUIRED_TIER.diamond_ore, 3);
  assert.equal(BLOCK_REQUIRED_TIER.obsidian, 4);
  assert.equal(BLOCK_REQUIRED_TIER.ancient_debris, 4);

  assert.ok(ARMOR_SLOT_RANK.head.netherite_helmet > ARMOR_SLOT_RANK.head.diamond_helmet);
  assert.ok(ARMOR_SLOT_RANK.head.turtle_helmet > ARMOR_SLOT_RANK.head.leather_helmet);
  assert.ok(ARMOR_SLOT_RANK.torso.iron_chestplate > ARMOR_SLOT_RANK.torso.golden_chestplate);
  assert.ok(WEAPON_RANK.netherite_sword > WEAPON_RANK.diamond_sword);
  assert.ok(WEAPON_RANK.diamond_sword > WEAPON_RANK.iron_sword);
  assert.ok(WEAPON_RANK.trident > WEAPON_RANK.diamond_axe);

  for (const nonStack of [
    'diamond_pickaxe', 'iron_sword', 'diamond_chestplate', 'turtle_helmet', 'shield', 'bow',
    'crossbow', 'trident', 'shears', 'flint_and_steel', 'fishing_rod', 'elytra',
    'totem_of_undying', 'water_bucket', 'lava_bucket', 'powder_snow_bucket', 'milk_bucket',
    'red_bed', 'shulker_box', 'blue_shulker_box', 'potion', 'splash_potion',
  ]) {
    assert.equal(isNonStackableItem(nonStack), true, nonStack);
  }
  for (const stackable of ['cobblestone', 'diamond', 'bucket', 'ender_pearl', 'bread', 'coal']) {
    assert.equal(isNonStackableItem(stackable), false, stackable);
  }

  for (const valuable of [
    'iron_pickaxe', 'diamond_sword', 'iron_helmet', 'shield', 'cooked_beef', 'bread',
    'iron_ore', 'iron_ingot', 'raw_iron', 'diamond', 'emerald', 'oak_log', 'crafting_table',
    'chest', 'furnace', 'water_bucket',
  ]) {
    assert.equal(isHighValueDrop(valuable), true, valuable);
  }
  for (const junk of ['dirt', 'cobblestone', 'gravel', 'rotten_flesh', 'spider_eye']) {
    assert.equal(isHighValueDrop(junk), false, junk);
  }

  assert.equal(FUEL_ITEMS_PER_UNIT.coal, 8);
  assert.equal(FUEL_ITEMS_PER_UNIT.charcoal, 8);
  assert.equal(FUEL_ITEMS_PER_UNIT.blaze_rod, 12);
  assert.equal(FUEL_ITEMS_PER_UNIT.coal_block, 80);
  assert.equal(FUEL_ITEMS_PER_UNIT.lava_bucket, 100);
  assert.equal(FUEL_ITEMS_PER_UNIT.dried_kelp_block, 20);
  assert.equal(FUEL_ITEMS_PER_UNIT.stick, 0.5);
  assert.equal(FUEL_ITEMS_PER_UNIT.scaffolding, 0.25);
  assert.equal(fuelUnitsFor('oak_planks'), 1.5);
  assert.equal(fuelUnitsFor('spruce_log'), 1.5);
  assert.equal(fuelUnitsFor('stripped_birch_log'), 1.5);
  assert.equal(fuelUnitsFor('acacia_wood'), 1.5);
  assert.equal(fuelUnitsFor('crimson_hyphae'), 1.5);
  assert.equal(fuelUnitsFor('bamboo_block'), 1.5);
  assert.equal(fuelUnitsFor('wooden_pickaxe'), 1.5);
  assert.equal(fuelUnitsFor('oak_boat'), 1.5);
  assert.equal(fuelUnitsFor('bamboo'), 0.25);
  assert.equal(fuelUnitsFor('stone'), 0);

  assert.deepEqual(SMELT_COMPATIBILITY, {
    ore: ['blast_furnace', 'furnace'],
    food: ['smoker', 'furnace'],
    general: ['furnace'],
  });
  assert.equal(smeltCategoryFor('raw_iron'), 'ore');
  assert.equal(smeltCategoryFor('iron_ingot'), 'ore');
  assert.equal(smeltCategoryFor('beef'), 'food');
  assert.equal(smeltCategoryFor('cooked_beef'), 'food');
  assert.equal(smeltCategoryFor('sand'), 'general');
  assert.equal(smeltCategoryFor('charcoal'), 'general');
  assert.deepEqual(compatibleFurnacesFor('raw_iron'), ['blast_furnace', 'furnace']);
  assert.deepEqual(compatibleFurnacesFor('cooked_beef'), ['smoker', 'furnace']);
  assert.deepEqual(compatibleFurnacesFor('glass'), ['furnace']);

  assert.equal(ITEM_ZH_LABELS.diamond, '钻石');
  assert.equal(formatItemZh('minecraft:diamond'), '钻石');
  assert.equal(formatItemZh('netherite_pickaxe'), '下界合金镐');
  assert.equal(formatItemZh('cherry_log'), '樱花原木');
  assert.equal(formatItemZh('stripped_oak_log'), '去皮橡木原木');
  assert.equal(formatItemZh('oak_wood'), '橡木');
  assert.equal(formatItemZh('white_bed'), '白色床');
  assert.equal(formatItemZh('iron_horse_armor'), '铁马铠');

  assert.deepEqual(MINERAL_CATEGORY_ITEMS.diamond, ['diamond', 'diamond_ore', 'deepslate_diamond_ore', 'diamond_block']);
  assert.equal(matchResourceCategory('包里有钻石吗', 'diamond'), true);
  assert.equal(matchResourceCategory('包里有钻石吗', 'diamond_ore'), true);
  assert.equal(matchResourceCategory('diamond', 'deepslate_diamond_ore'), true);
  assert.equal(matchResourceCategory('包里有钻石吗', 'diamond_pickaxe'), false);
  assert.equal(matchResourceCategory('diamond', 'diamond_chestplate'), false);
  assert.equal(matchResourceCategory('铁矿', 'raw_iron'), true);
  assert.equal(matchResourceCategory('铁', 'iron_pickaxe'), false);
  assert.equal(matchResourceCategory('gold', 'gold_ingot'), true);
  assert.equal(matchResourceCategory('gold', 'golden_apple'), false);
  assert.equal(matchResourceCategory('煤炭', 'coal'), true);
  assert.equal(matchResourceCategory('coal', 'charcoal'), false);
  assert.equal(matchResourceCategory('红石', 'redstone'), true);
  assert.equal(matchResourceCategory('红石', 'redstone_torch'), false);
  assert.equal(matchResourceCategory('青金石', 'lapis_lazuli'), true);
  assert.equal(matchResourceCategory('绿宝石', 'emerald'), true);
  assert.equal(matchResourceCategory('铜矿', 'copper_ore'), true);
});

test('Wave 1A log-hygiene rotateLogIfNeeded handles missing, under-limit, multi-backup, and gap backups', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-ovo-log-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logPath = join(dir, 'daemon.log');

  assert.deepEqual(await rotateLogIfNeeded(logPath), { rotated: false, reason: 'missing' });

  writeFileSync(logPath, 'small', 'utf8');
  assert.deepEqual(await rotateLogIfNeeded(logPath, { maxBytes: 100 }), { rotated: false, size: 5 });
  assert.equal(readFileSync(logPath, 'utf8'), 'small');

  // Rotate with .2 present and .1 missing (transient missing intermediate backup), plus stale .3.
  writeFileSync(`${logPath}.2`, 'old-2', 'utf8');
  writeFileSync(`${logPath}.3`, 'old-3', 'utf8');
  writeFileSync(logPath, 'x'.repeat(120), 'utf8');
  const r1 = await rotateLogIfNeeded(logPath, { maxBytes: 100, keepBackups: 2 });
  assert.equal(r1.rotated, true);
  assert.equal(r1.size, 120);
  assert.equal(existsSync(logPath), false);
  assert.equal(readFileSync(`${logPath}.1`, 'utf8'), 'x'.repeat(120));
  assert.equal(readFileSync(`${logPath}.2`, 'utf8'), 'old-2');
  assert.equal(existsSync(`${logPath}.3`), false);

  // Next rotation shifts .1 -> .2 and moves new log -> .1.
  writeFileSync(logPath, 'y'.repeat(150), 'utf8');
  const r2 = await rotateLogIfNeeded(logPath, { maxBytes: 100, keepBackups: 2 });
  assert.equal(r2.rotated, true);
  assert.equal(readFileSync(`${logPath}.1`, 'utf8'), 'y'.repeat(150));
  assert.equal(readFileSync(`${logPath}.2`, 'utf8'), 'x'.repeat(120));
});

test('Wave 1A PLAYBOOK_SPECS, CONTRACT_PARAM_KEYS, validatePlaybookParams, aliases, and extended params', () => {
  assert.equal(Object.isFrozen(PLAYBOOK_SPECS), true);
  assert.equal(Object.isFrozen(PLAYBOOK_VALIDATORS), true);
  assert.equal(Object.isFrozen(CONTRACT_PARAM_KEYS), true);
  assert.deepEqual(Object.keys(PLAYBOOK_SPECS), [...PLAYBOOK_IDS]);

  // Strict unknown key & unsupported mode rejection remain enforced.
  assert.throws(() => normalizeRunScriptInvocation({ steps: [] }), { code: ERROR_CODES.BAD_ARGUMENT });
  assert.throws(() => validatePlaybookParams('survey', { bogusKey: 1 }), { code: ERROR_CODES.BAD_ARGUMENT });
  assert.throws(() => validatePlaybookParams('survey', { avoidHazards: true, checkHazards: false }), { code: ERROR_CODES.BAD_ARGUMENT });

  // Aliases normalize to canonical keys across survey, transfer, sustain, produce, tend.
  assert.equal(validatePlaybookParams('survey', { kind: 'entities', category: 'hostile', checkHazards: true, includeScan: true }).avoidHazards, true);
  assert.deepEqual(
    validatePlaybookParams('transfer', { mode: 'give', player: 'Alex', item: 'bread', count: 4, freeSlots: 2, pos: { x: 1, y: 64, z: 2 } }),
    { mode: 'give', toPlayer: 'Alex', item: 'bread', count: 4, minEmptySlots: 2, chestPos: { x: 1, y: 64, z: 2 } }
  );
  assert.equal(validatePlaybookParams('transfer', { mode: 'stash', chest: { x: 2, y: 64, z: 3 }, strictCount: true, silent: true }).chestPos.x, 2);
  assert.deepEqual(
    validatePlaybookParams('sustain', { needs: ['food', 'tool', 'armor', 'weapon', 'shield', 'gear', 'torch', 'rest', 'auto'], tool: 'iron_pickaxe', maxCrafts: 0, minToolTier: 3 }),
    { needs: ['food', 'tool', 'armor', 'weapon', 'shield', 'gear', 'torch', 'rest', 'auto'], minFood: 14, minHealth: 12, toolItem: 'iron_pickaxe', maxCrafts: 0, minToolTier: 3, chestSearchRadius: 16, maxChestPeeks: 3 }
  );
  assert.deepEqual(
    validatePlaybookParams('produce', { method: 'smelt', input: 'raw_iron', output: 'iron_ingot', furnacePos: { x: 3, y: 64, z: 4 }, fuel: 'coal', maxPolls: 10, pollMs: 500 }),
    { count: 1, method: 'smelt', input: 'raw_iron', output: 'iron_ingot', stationPos: { x: 3, y: 64, z: 4 }, fuelItem: 'coal', useTable: true, maxPolls: 10, pollMs: 500 }
  );
  assert.equal(validatePlaybookParams('produce', { item: 'torch', pos: { x: 0, y: 64, z: 0 } }).stationPos.x, 0);
  assert.throws(() => validatePlaybookParams('produce', { method: 'craft' }), { code: ERROR_CODES.BAD_ARGUMENT });

  // gather extended params & count mode without overriding net_gain=16
  assert.deepEqual(
    validatePlaybookParams('gather', { block: 'oak_log', count: 6, allowToolCraft: true, allowDiamondCraft: false, silent: true }),
    { block: 'oak_log', count: 6, radius: 48, collectDrops: true, allowToolCraft: true, allowDiamondCraft: false, silent: true }
  );

  // travel extended params & safe route guards
  assert.equal(validatePlaybookParams('travel', { mode: 'entity', player: 'Alex', steps: 4, segmentDist: 16, maxBreak: 8, allowBridge: true }).player, 'Alex');
  assert.throws(() => validatePlaybookParams('travel', { to: { x: 1, y: 64, z: 0 }, route: 'safe', maxBreak: 1 }), { code: ERROR_CODES.BAD_ARGUMENT });
  assert.throws(() => validatePlaybookParams('travel', { to: { x: 1, y: 64, z: 0 }, route: 'safe', allowBridge: true }), { code: ERROR_CODES.BAD_ARGUMENT });

  // place optional block rules + per-cell block/item/posture
  assert.equal(validatePlaybookParams('place', { mode: 'ignite', ignitePos: { x: 0, y: 64, z: 0 } }).mode, 'ignite');
  assert.equal(validatePlaybookParams('place', { mode: 'light', radius: 12 }).mode, 'light');
  assert.equal(validatePlaybookParams('place', { cells: [{ pos: { x: 1, y: 64, z: 1 }, block: 'oak_planks', item: 'oak_planks', posture: 'sneak' }] }).cells[0].posture, 'sneak');
  assert.throws(() => validatePlaybookParams('place', { cells: [{ pos: { x: 1, y: 64, z: 1 } }] }), { code: ERROR_CODES.BAD_ARGUMENT });

  // tend extended params + aliases
  assert.deepEqual(
    validatePlaybookParams('tend', { mode: 'interact_entity', entityName: 'villager', maxActions: 5, silent: true }),
    { action: 'interact_entity', entityName: 'villager', limit: 5, radius: 12, silent: true }
  );
  assert.throws(() => validatePlaybookParams('tend', { crop: 'wheat', crops: ['carrots'] }), { code: ERROR_CODES.BAD_ARGUMENT });
});

test('R1F-1: compound-clause owner stop phrases and sustain A2 chest-borrow/maxCrafts bounds', () => {
  // F7: compound clauses evaluate each clause independently while preserving per-clause exclusions.
  for (const stopMsg of [
    '先停一下，等雨停再过来',
    '停一下，别挖了',
    '先停一下！等雨停再过来',
    '先停一下\n等雨停再过来',
    'stop, wait at the bus stop',
  ]) {
    assert.equal(isOwnerStopPhrase(stopMsg), true, `expected true for "${stopMsg}"`);
  }

  for (const nonStopMsg of [
    '等雨停再过来',
    '等雨停再走',
    '别停，继续挖',
    '不要停下来',
    '刚才为什么停了',
    '等一下再停',
    '别停下',
    '别停\n继续挖',
  ]) {
    assert.equal(isOwnerStopPhrase(nonStopMsg), false, `expected false for "${nonStopMsg}"`);
  }

  // F2: sustain allows maxCrafts: 0 and enforces Decision A2 chest peek bounds.
  const sustainSpec = getPlaybookSpec('sustain');
  assert.equal(sustainSpec.paramsSchema.maxCrafts.min, 0);
  assert.equal(sustainSpec.paramsSchema.maxChestPeeks.min, 0);
  assert.equal(sustainSpec.paramsSchema.maxChestPeeks.max, 3);
  assert.equal(sustainSpec.paramsSchema.maxChestPeeks.default, 3);
  assert.equal(sustainSpec.paramsSchema.chestSearchRadius.min, 1);
  assert.equal(sustainSpec.paramsSchema.chestSearchRadius.max, 20);
  assert.equal(sustainSpec.paramsSchema.chestSearchRadius.default, 16);

  const borrowOnly = validatePlaybookParams('sustain', { needs: ['tool'], maxCrafts: 0, maxChestPeeks: 0, chestSearchRadius: 1 });
  assert.equal(borrowOnly.maxCrafts, 0);
  assert.equal(borrowOnly.maxChestPeeks, 0);
  assert.equal(borrowOnly.chestSearchRadius, 1);

  const boundedMax = validatePlaybookParams('sustain', { needs: ['tool'], maxChestPeeks: 3, chestSearchRadius: 20 });
  assert.equal(boundedMax.maxChestPeeks, 3);
  assert.equal(boundedMax.chestSearchRadius, 20);

  for (const badParams of [
    { maxCrafts: -1 },
    { maxChestPeeks: -1 },
    { maxChestPeeks: 4 },
    { maxChestPeeks: 1.5 },
    { chestSearchRadius: 0 },
    { chestSearchRadius: 21 },
    { chestSearchRadius: 16.5 },
  ]) {
    assert.throws(
      () => validatePlaybookParams('sustain', badParams),
      { code: ERROR_CODES.BAD_ARGUMENT },
      JSON.stringify(badParams)
    );
  }
});

test('contracts item-catalog safe foods, resource category labels, and geometry helpers', () => {
  // 1. Canonical safe food exports
  assert.equal(Object.isFrozen(SAFE_FOODS_RANKED), true);
  assert.equal(Object.isFrozen(KNOWN_SAFE_FOODS), true);
  assert.equal(KNOWN_SAFE_FOODS instanceof Set, true);
  assert.equal(new Set(SAFE_FOODS_RANKED).size, SAFE_FOODS_RANKED.length);
  assert.equal(KNOWN_SAFE_FOODS.size, SAFE_FOODS_RANKED.length);
  assert.throws(() => KNOWN_SAFE_FOODS.add('rotten_flesh'), TypeError);
  assert.throws(() => KNOWN_SAFE_FOODS.delete('bread'), TypeError);
  assert.throws(() => KNOWN_SAFE_FOODS.clear(), TypeError);

  const expectedSafeFoods = [
    'apple', 'baked_potato', 'beetroot', 'beetroot_soup', 'bread', 'carrot',
    'cooked_beef', 'cooked_chicken', 'cooked_cod', 'cooked_mutton', 'cooked_porkchop',
    'cooked_rabbit', 'cooked_salmon', 'cookie', 'dried_kelp', 'enchanted_golden_apple',
    'glow_berries', 'golden_apple', 'golden_carrot', 'honey_bottle', 'melon_slice',
    'mushroom_stew', 'potato', 'pumpkin_pie', 'rabbit_stew', 'sweet_berries',
  ];
  assert.equal(SAFE_FOODS_RANKED.length, expectedSafeFoods.length);
  for (const food of expectedSafeFoods) {
    assert.equal(KNOWN_SAFE_FOODS.has(food), true, `KNOWN_SAFE_FOODS missing ${food}`);
    assert.equal(isSafeFood(food), true, `isSafeFood(${food})`);
    assert.equal(isSafeFood(` minecraft:${food} `), true, `isSafeFood(minecraft:${food})`);
  }

  // Ranking keeps preferred cooked staples first and rare gapples at the tail.
  assert.equal(SAFE_FOODS_RANKED[0], 'cooked_beef');
  assert.equal(SAFE_FOODS_RANKED[1], 'cooked_porkchop');
  assert.ok(SAFE_FOODS_RANKED.indexOf('bread') < SAFE_FOODS_RANKED.indexOf('baked_potato'));
  assert.ok(SAFE_FOODS_RANKED.indexOf('potato') < SAFE_FOODS_RANKED.indexOf('golden_apple'));
  assert.ok(SAFE_FOODS_RANKED.indexOf('golden_apple') < SAFE_FOODS_RANKED.indexOf('enchanted_golden_apple'));

  for (const unsafeFood of [
    'rotten_flesh', 'spider_eye', 'pufferfish', 'poisonous_potato', 'chorus_fruit', 'suspicious_stew',
    'chicken', 'beef', 'porkchop', 'mutton', 'rabbit', 'cod', 'salmon',
    'minecraft:rotten_flesh', 'minecraft:chicken', 'diamond_sword', '', null, undefined, '__proto__', 'constructor',
  ]) {
    assert.equal(isSafeFood(unsafeFood), false, `expected unsafe/non-food false for ${String(unsafeFood)}`);
  }

  // 2. matchResourceCategoryLabel aligns with RESOURCE_CATEGORY_RULES and tool/armor exclusions
  const labelCases = [
    ['包里有绿宝石吗', '绿宝石'],
    ['emerald', '绿宝石'],
    ['青金石还有多少', '青金石'],
    ['lapis_lazuli', '青金石'],
    ['包里有钻石吗', '钻石'],
    ['diamond', '钻石'],
    ['红石粉', '红石'],
    ['redstone', '红石'],
    ['木炭够不够', '木炭'],
    ['charcoal', '木炭'],
    ['煤炭还有吗', '煤炭'],
    ['coal', '煤炭'],
    ['铁矿有多少', '铁矿/铁'],
    ['iron', '铁矿/铁'],
    ['金锭还有几个', '金矿/金'],
    ['gold', '金矿/金'],
    ['铜矿', '铜矿/铜'],
    ['copper', '铜矿/铜'],
    ['圆石够吗', '石料'],
    ['cobblestone', '石料'],
    ['原木还有吗', '木材'],
    ['oak logs', '木材'],
    ['火把够吗', '火把'],
    ['torch', '火把'],
  ];
  for (const [query, expectedLabel] of labelCases) {
    assert.equal(matchResourceCategoryLabel(query), expectedLabel, query);
  }
  for (const nonResourceQuery of [
    '', '   ', null, undefined, '小麦', '面包',
    '包里有钻石镐吗', 'diamond sword', '铁桶', '金苹果', '金胡萝卜',
  ]) {
    assert.equal(matchResourceCategoryLabel(nonResourceQuery), null, String(nonResourceQuery));
  }

  // 3. Pure geometry helpers
  assert.equal(isValidPoint({ x: 1, y: 64, z: -2 }), true);
  assert.equal(isValidPoint({ x: 1.5, y: 64.25, z: -0.5, extra: true }), true);
  for (const badPoint of [
    null, undefined, '1,64,0', 123, [], [1, 64, 0], {},
    { x: 1, y: 64 }, { x: '1', y: 64, z: 0 }, { x: NaN, y: 64, z: 0 },
    { x: 1, y: Infinity, z: 0 }, { x: 1, y: 64, z: -Infinity },
  ]) {
    assert.equal(isValidPoint(badPoint), false, JSON.stringify(badPoint));
    assert.equal(toCellKey(badPoint), null, JSON.stringify(badPoint));
    assert.equal(toRegionKey('overworld', badPoint), null, JSON.stringify(badPoint));
    assert.equal(toRegionKey(badPoint), null, JSON.stringify(badPoint));
  }

  assert.equal(toCellKey({ x: 1.9, y: 64.0, z: -0.1 }), '1,64,-1');
  assert.equal(toCellKey({ x: -0.0, y: 0, z: 0 }), '0,0,0');

  assert.equal(toRegionKey('overworld', { x: 4, y: 64, z: -1 }), 'overworld|1,16,-1');
  assert.equal(toRegionKey('the_nether', { x: -4, y: 31, z: -5 }), 'the_nether|-1,7,-2');
  assert.equal(toRegionKey(' overworld ', { x: 0, y: 64, z: 0 }), 'overworld|0,16,0');
  assert.equal(toRegionKey(null, { x: 4, y: 64, z: -1 }), '1,16,-1');
  assert.equal(toRegionKey(undefined, { x: 4, y: 64, z: -1 }), '1,16,-1');
  assert.equal(toRegionKey('', { x: 4, y: 64, z: -1 }), '1,16,-1');
  assert.equal(toRegionKey({ x: 4, y: 64, z: -1 }), '1,16,-1');
  assert.equal(toRegionKey('overworld'), null);
});

test('Stream K contracts: mc.find open_face, mc.use fire gesture, mc.attack mode/radius32, and survey/sustain playbooks', () => {
  // 1. mc.find exposedOnly: boolean | "open_face"
  assert.equal(validateCapabilityArgs('mc.find', { kind: 'blocks', name: 'diamond_ore', exposedOnly: 'open_face' }).exposedOnly, 'open_face');
  assert.equal(validateCapabilityArgs('mc.find', { kind: 'blocks', name: 'diamond_ore', exposedOnly: true }).exposedOnly, true);
  assert.equal(validateCapabilityArgs('mc.find', { kind: 'blocks', name: 'diamond_ore', exposedOnly: false }).exposedOnly, false);
  for (const badExposed of ['open', 'OPEN_FACE', 'true', 1, null, {}]) {
    assert.throws(
      () => validateCapabilityArgs('mc.find', { kind: 'blocks', name: 'stone', exposedOnly: badExposed }),
      { code: ERROR_CODES.BAD_ARGUMENT },
      JSON.stringify(badExposed)
    );
  }
  const findCap = getCapability('mc.find');
  assert.match(findCap.signature, /exposedOnly\?:\s*boolean\|"open_face"/);
  const findExposedParam = findCap.params.find((p) => p.name === 'exposedOnly');
  assert.equal(findExposedParam.type, 'boolean|"open_face"');
  assert.match(findExposedParam.description, /open_face/);

  // 2. mc.use gesture: "fire" (only valid with via="held") + preserved bow semantics
  assert.deepEqual(
    validateCapabilityArgs('mc.use', { via: 'held', held: 'bow', gesture: 'fire', aim: { entityId: 7 } }),
    { via: 'held', hand: 'main', gesture: 'fire', holdMs: 0, timeoutMs: 1500, held: 'bow', aim: { entityId: 7 } }
  );
  assert.equal(
    validateCapabilityArgs('mc.use', { via: 'held', held: 'crossbow', gesture: 'fire', aim: { point: { x: 12, y: 65, z: -4 } } }).gesture,
    'fire'
  );
  assert.equal(validateCapabilityArgs('mc.use', { via: 'held', held: 'bow', gesture: 'hold', holdMs: 0 }).holdMs, 0);
  assert.equal(validateCapabilityArgs('mc.use', { via: 'held', gesture: 'release' }).gesture, 'release');
  assert.equal(validateCapabilityArgs('mc.use', { via: 'held', held: 'bow', gesture: 'hold', holdMs: 900 }).holdMs, 900);
  for (const badViaUse of [
    { via: 'block', gesture: 'fire', aim: { pos: { x: 0, y: 64, z: 0 } } },
    { via: 'entity', gesture: 'fire', aim: { entityId: 7 } },
    { via: 'block', gesture: 'release', aim: { pos: { x: 0, y: 64, z: 0 } } },
    { via: 'entity', gesture: 'cancel', aim: { entityId: 7 } },
    { via: 'held', gesture: 'shoot' },
  ]) {
    assert.throws(() => validateCapabilityArgs('mc.use', badViaUse), { code: ERROR_CODES.BAD_ARGUMENT }, JSON.stringify(badViaUse));
  }
  const useCap = getCapability('mc.use');
  assert.match(useCap.signature, /"tap"\|"hold"\|"release"\|"cancel"\|"fire"/);
  const useGestureParam = useCap.params.find((p) => p.name === 'gesture');
  assert.match(useGestureParam.type, /"fire"/);
  assert.match(useGestureParam.description, /ballistic/i);

  // 3. mc.attack mode?: "melee"|"ranged"|"auto" and radius 1..32
  for (const mode of ['melee', 'ranged', 'auto']) {
    assert.equal(validateCapabilityArgs('mc.attack', { target: 'skeleton', mode, radius: 32 }).mode, mode);
  }
  assert.equal(validateCapabilityArgs('mc.attack', { target: 'zombie', radius: 25 }).radius, 25);
  assert.equal(validateCapabilityArgs('mc.attack', { target: 'zombie', radius: 32 }).radius, 32);
  for (const badMode of ['bow', 'shoot', '', null, 123]) {
    assert.throws(() => validateCapabilityArgs('mc.attack', { mode: badMode }), { code: ERROR_CODES.BAD_ARGUMENT }, JSON.stringify(badMode));
  }
  const attackCap = getCapability('mc.attack');
  assert.match(attackCap.signature, /mode\?:\s*"melee"\|"ranged"\|"auto"/);
  assert.equal(attackCap.params.find((p) => p.name === 'radius').description.includes('1..32'), true);
  assert.equal(attackCap.params.find((p) => p.name === 'mode').default, 'melee');

  // 4. Playbooks: survey exposedOnly + sustain/gather descriptions
  assert.equal(validatePlaybookParams('survey', { exposedOnly: 'open_face' }).exposedOnly, 'open_face');
  assert.equal(validatePlaybookParams('survey', { exposedOnly: true }).exposedOnly, true);
  assert.equal(validatePlaybookParams('survey', { exposedOnly: false }).exposedOnly, false);
  for (const badSurveyExposed of ['open', 1, null]) {
    assert.throws(() => validatePlaybookParams('survey', { exposedOnly: badSurveyExposed }), { code: ERROR_CODES.BAD_ARGUMENT });
  }
  const sustainSpec = getPlaybookSpec('sustain');
  assert.match(sustainSpec.paramsSchema.needs.description, /shield/i);
  assert.match(sustainSpec.summary, /shield/i);
});

test('Stream K single-source item-catalog: BLOCK_MATCH_GROUPS, HARVEST_PRODUCT_MAP, and DISPLAY_FAMILY_MAP', () => {
  assert.equal(typeof contracts.resolveBlockMatchNames, 'function');
  assert.equal(typeof contracts.resolveHarvestProducts, 'function');
  assert.equal(typeof contracts.resolveDisplayFamily, 'function');
  assert.equal(typeof contracts.isLogItemName, 'function');
  assert.equal(typeof contracts.isOreItemName, 'function');

  assert.equal(Object.isFrozen(contracts.BLOCK_MATCH_GROUPS), true);
  assert.equal(Object.isFrozen(contracts.BLOCK_MATCH_GROUPS.raw_iron), true);
  assert.equal(Object.isFrozen(contracts.HARVEST_PRODUCT_MAP), true);
  assert.equal(Object.isFrozen(contracts.HARVEST_PRODUCT_MAP.iron_ore), true);
  assert.equal(Object.isFrozen(contracts.DISPLAY_FAMILY_MAP), true);

  // BLOCK_MATCH_GROUPS + resolveBlockMatchNames
  assert.deepEqual(contracts.resolveBlockMatchNames('raw_iron'), ['iron_ore', 'deepslate_iron_ore']);
  assert.deepEqual(contracts.resolveBlockMatchNames('minecraft:iron'), ['iron_ore', 'deepslate_iron_ore']);
  assert.deepEqual(contracts.resolveBlockMatchNames('iron_ore'), ['iron_ore', 'deepslate_iron_ore']);
  assert.deepEqual(contracts.resolveBlockMatchNames('gold'), ['gold_ore', 'deepslate_gold_ore', 'nether_gold_ore']);
  assert.deepEqual(contracts.resolveBlockMatchNames('copper'), ['copper_ore', 'deepslate_copper_ore']);
  assert.deepEqual(contracts.resolveBlockMatchNames('diamond'), ['diamond_ore', 'deepslate_diamond_ore']);
  assert.deepEqual(contracts.resolveBlockMatchNames('coal'), ['coal_ore', 'deepslate_coal_ore']);
  assert.deepEqual(contracts.resolveBlockMatchNames('redstone'), ['redstone_ore', 'deepslate_redstone_ore']);
  assert.deepEqual(contracts.resolveBlockMatchNames('lapis'), ['lapis_ore', 'deepslate_lapis_ore']);
  assert.deepEqual(contracts.resolveBlockMatchNames('lapis_lazuli'), ['lapis_ore', 'deepslate_lapis_ore']);
  assert.deepEqual(contracts.resolveBlockMatchNames('emerald'), ['emerald_ore', 'deepslate_emerald_ore']);
  assert.deepEqual(contracts.resolveBlockMatchNames('quartz'), ['nether_quartz_ore']);
  assert.deepEqual(contracts.resolveBlockMatchNames('cobblestone'), ['stone', 'cobblestone']);
  assert.deepEqual(contracts.resolveBlockMatchNames('stone'), ['stone', 'cobblestone']);
  assert.deepEqual(contracts.resolveBlockMatchNames('cobbled_deepslate'), ['deepslate', 'cobbled_deepslate']);
  assert.deepEqual(contracts.resolveBlockMatchNames('deepslate'), ['deepslate', 'cobbled_deepslate']);
  assert.deepEqual(contracts.resolveBlockMatchNames('oak_log'), ['oak_log', 'stripped_oak_log']);
  assert.deepEqual(contracts.resolveBlockMatchNames('bamboo_block'), ['bamboo_block', 'stripped_bamboo_block']);
  assert.deepEqual(contracts.resolveBlockMatchNames('crimson_stem'), ['crimson_stem', 'stripped_crimson_stem']);
  assert.deepEqual(contracts.resolveBlockMatchNames('#logs'), ['#logs']);
  assert.deepEqual(contracts.resolveBlockMatchNames('logs'), ['#logs']);
  assert.deepEqual(contracts.resolveBlockMatchNames('wood'), ['#logs']);
  assert.deepEqual(contracts.resolveBlockMatchNames('#ores'), ['#ores']);
  assert.deepEqual(contracts.resolveBlockMatchNames('ores'), ['#ores']);
  assert.deepEqual(contracts.resolveBlockMatchNames('ore'), ['#ores']);
  assert.deepEqual(contracts.resolveBlockMatchNames('stations'), ['#stations']);
  assert.deepEqual(contracts.resolveBlockMatchNames('fluids'), ['#fluids']);
  assert.deepEqual(contracts.resolveBlockMatchNames('beds'), ['#beds']);
  assert.deepEqual(contracts.resolveBlockMatchNames('clay_ball'), ['clay']);
  assert.deepEqual(contracts.resolveBlockMatchNames('clay'), ['clay']);
  assert.deepEqual(contracts.resolveBlockMatchNames('flint'), ['gravel']);
  assert.deepEqual(contracts.resolveBlockMatchNames('gravel'), ['gravel']);
  assert.deepEqual(contracts.resolveBlockMatchNames('glowstone_dust'), ['glowstone']);
  assert.deepEqual(contracts.resolveBlockMatchNames('glowstone'), ['glowstone']);
  assert.deepEqual(contracts.resolveBlockMatchNames('obsidian'), ['obsidian']);
  assert.deepEqual(contracts.resolveBlockMatchNames('netherrack'), ['netherrack']);
  assert.deepEqual(contracts.resolveBlockMatchNames('__proto__'), []);
  assert.deepEqual(contracts.resolveBlockMatchNames(''), []);

  // HARVEST_PRODUCT_MAP + resolveHarvestProducts (strictly separates ore vs nugget vs ingot)
  assert.deepEqual(contracts.resolveHarvestProducts('iron_ore'), ['raw_iron', 'iron_ore', 'deepslate_iron_ore']);
  assert.deepEqual(contracts.resolveHarvestProducts('deepslate_iron_ore'), ['raw_iron', 'deepslate_iron_ore', 'iron_ore']);
  assert.deepEqual(contracts.resolveHarvestProducts('iron'), ['raw_iron', 'iron_ore', 'deepslate_iron_ore']);
  assert.equal(contracts.resolveHarvestProducts('iron_ore').includes('iron_ingot'), false);
  assert.equal(contracts.resolveHarvestProducts('iron_ore').includes('iron_nugget'), false);
  assert.equal(contracts.resolveHarvestProducts('iron').includes('iron_ingot'), false);
  assert.deepEqual(contracts.resolveHarvestProducts('iron_ingot'), ['iron_ingot']);
  assert.deepEqual(contracts.resolveHarvestProducts('nether_gold_ore'), ['gold_nugget', 'nether_gold_ore']);
  assert.deepEqual(contracts.resolveHarvestProducts('gold_ore'), ['raw_gold', 'gold_ore', 'deepslate_gold_ore']);
  assert.equal(contracts.resolveHarvestProducts('gold_ore').includes('gold_ingot'), false);
  assert.equal(contracts.resolveHarvestProducts('gold_ore').includes('gold_nugget'), false);
  assert.deepEqual(contracts.resolveHarvestProducts('stone'), ['cobblestone', 'stone']);
  assert.deepEqual(contracts.resolveHarvestProducts('deepslate'), ['cobbled_deepslate', 'deepslate']);
  assert.deepEqual(contracts.resolveHarvestProducts('clay'), ['clay_ball', 'clay']);
  assert.deepEqual(contracts.resolveHarvestProducts('gravel'), ['flint', 'gravel']);
  assert.deepEqual(contracts.resolveHarvestProducts('flint'), ['flint']);
  assert.deepEqual(contracts.resolveHarvestProducts('glowstone'), ['glowstone_dust', 'glowstone']);
  assert.deepEqual(contracts.resolveHarvestProducts('ancient_debris'), ['netherite_scrap', 'ancient_debris']);
  assert.deepEqual(contracts.resolveHarvestProducts('coal_ore'), ['coal', 'coal_ore', 'deepslate_coal_ore']);
  assert.deepEqual(contracts.resolveHarvestProducts('diamond_ore'), ['diamond', 'diamond_ore', 'deepslate_diamond_ore']);
  assert.deepEqual(contracts.resolveHarvestProducts('emerald_ore'), ['emerald', 'emerald_ore', 'deepslate_emerald_ore']);
  assert.deepEqual(contracts.resolveHarvestProducts('redstone_ore'), ['redstone', 'redstone_ore', 'deepslate_redstone_ore']);
  assert.deepEqual(contracts.resolveHarvestProducts('lapis_ore'), ['lapis_lazuli', 'lapis_ore', 'deepslate_lapis_ore']);
  assert.deepEqual(contracts.resolveHarvestProducts('nether_quartz_ore'), ['quartz', 'nether_quartz_ore']);
  assert.deepEqual(contracts.resolveHarvestProducts(['minecraft:stone', 'coal_ore']), ['cobblestone', 'stone', 'coal', 'coal_ore', 'deepslate_coal_ore']);

  // isLogItemName / isOreItemName
  assert.equal(contracts.isLogItemName('oak_log'), true);
  assert.equal(contracts.isLogItemName('minecraft:stripped_cherry_log'), true);
  assert.equal(contracts.isLogItemName('warped_stem'), true);
  assert.equal(contracts.isLogItemName('bamboo_block'), true);
  assert.equal(contracts.isLogItemName('stripped_bamboo_block'), true);
  assert.equal(contracts.isLogItemName('oak_planks'), false);
  assert.equal(contracts.isLogItemName('__proto__'), false);

  assert.equal(contracts.isOreItemName('raw_iron'), true);
  assert.equal(contracts.isOreItemName('minecraft:deepslate_iron_ore'), true);
  assert.equal(contracts.isOreItemName('gold_nugget'), true);
  assert.equal(contracts.isOreItemName('nether_gold_ore'), true);
  assert.equal(contracts.isOreItemName('ancient_debris'), true);
  assert.equal(contracts.isOreItemName('netherite_scrap'), true);
  assert.equal(contracts.isOreItemName('iron_ingot'), false);
  assert.equal(contracts.isOreItemName('iron_nugget'), false);
  assert.equal(contracts.isOreItemName('gold_ingot'), false);
  assert.equal(contracts.isOreItemName('copper_ingot'), false);
  assert.equal(contracts.isOreItemName('charcoal'), false);
  assert.equal(contracts.isOreItemName('cobblestone'), false);

  // DISPLAY_FAMILY_MAP + resolveDisplayFamily
  assert.equal(contracts.resolveDisplayFamily('iron_ingot'), 'iron');
  assert.equal(contracts.resolveDisplayFamily('raw_iron'), 'iron');
  assert.equal(contracts.resolveDisplayFamily('minecraft:deepslate_iron_ore'), 'iron');
  assert.equal(contracts.resolveDisplayFamily('gold_nugget'), 'gold');
  assert.equal(contracts.resolveDisplayFamily('lapis_lazuli'), 'lapis');
  assert.equal(contracts.resolveDisplayFamily('nether_quartz_ore'), 'quartz');
  assert.equal(contracts.resolveDisplayFamily('ancient_debris'), 'netherite');
  assert.equal(contracts.resolveDisplayFamily('cobblestone'), 'stone');
  assert.equal(contracts.resolveDisplayFamily('oak_log'), 'wood');
  assert.equal(contracts.resolveDisplayFamily('__proto__'), null);
  assert.equal(contracts.resolveDisplayFamily('unknown_item'), null);
});
