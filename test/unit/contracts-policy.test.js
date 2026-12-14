import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as parseJs } from 'acorn';
import { API_DOC_FILES, renderApiDocs, renderApiDocFiles } from '../../scripts/gen-api-docs.mjs';
import { installPlugin } from '../../scripts/install-plugin.mjs';
import * as contracts from '../../dist/contracts/index.js';
import {
  ALL_BED_BLOCKS, ALWAYS_EDIBLE_FOODS, API_VERSION, ARMOR_SLOT_RANK, BLOCK_REQUIRED_TIER, BULK_JUNK_ITEMS, CAPABILITY_DOMAINS, CONTRACT_PARAM_KEYS,
  CROP_CATALOG, CROP_HARVEST_RESULTS, CROP_HARVEST_SOURCES, ContractError, ERROR_CODES, FUEL_ITEMS_PER_UNIT,
  ITEM_ZH_LABELS, KNOWN_SAFE_FOODS, LIMITS, LIVING_CROP_MATURE_AGE, MCP_TOOLS, MCP_TOOL_NAMES,
  MINERAL_CATEGORY_ITEMS, PICKAXE_TIERS, PLAYBOOK_CATALOG, PLAYBOOK_IDS, PLAYBOOK_SPECS, PLAYBOOK_VALIDATORS,
  PREFERRED_FUELS, PROTECTED_GEAR_ITEMS, RISKY_FOODS, SAFE_FOODS_RANKED, SCRIPT_CAPABILITIES, SEED_TO_CROP, SMELT_COMPATIBILITY,
  SURVIVAL_RULES_1201, TAMEABLE_ENTITY_NAMES, TIER_TO_PICKAXE, TWO_TALL_PLANTS, WEAPON_RANK,
  buildRuntimeSurvivalPolicy, checkPipelineTail, classifyReceipt, compatibleFurnacesFor, ensureSharedSecret, formatItemZh,
  fuelUnitsFor, getMcpTool, getPlaybookSpec, isAirBlockName, isBrokenReplacementBlockName,
  isFallingBlockName, isFireBlockName, isFluidBlockName, isFuelItem, isHighValueDrop, isLavaBlockName,
  isNonStackableItem, isOreYDeviated, isProtectedGearItem, isSafeFood, isTwoTallPlantName, isUnbreakableBlockName,
  isValidPoint, isValidSecretHex, isWaterBlock, isWaterBlockName, isWaterloggedState, mapPipelineRefs,
  matchResourceCategory, matchResourceCategoryLabel, mergeEffects, normalizeBlockName, normalizeError,
  normalizePipelineExpect, normalizePipelineInvocation, normalizeRunScriptInvocation, resolveOreYBand, rotateLogIfNeeded,
  smeltCategoryFor, toCellKey, toRegionKey, validateCapabilityArgs, validatePlaybookParams,
} from '../../dist/contracts/index.js';
import * as bodyFoodCatalog from '../../dist/body/survival/food-catalog.js';
import { TWO_TALL_PLACEABLES } from '../../dist/body/v5/use/shared.js';
import { getCapability } from '../../dist/contracts/capabilities.js';
import { assertItemRef, assertPrepSteps } from '../../dist/contracts/validators.js';
import {
  BlockWritePolicy, CommandPolicy, OwnerRegistry, assertLegalCombatTarget, canSweepSafely,
  isHostileEntity, isNonCombatEntity, isOwnerStopPhrase, isPlayerEntity,
} from '../../dist/policy/index.js';
import { PLAYBOOK_MODULES } from '../../dist/runner/playbooks/index.js';
import { ScriptRunner } from '../../dist/runner/index.js';

function makeTempDir(t, prefix = 'gemini-ovo-cp-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function slugifyHeading(text) {
  return text.replace(/`/g, '').trim().toLowerCase().replace(/[^a-z0-9 _-]/g, '').replace(/\s+/g, '-');
}
function stripFencedCode(md) { return md.replace(/^```[\s\S]*?^```/gm, ''); }
function extractHeadingSlugs(md) {
  return new Set(Array.from(stripFencedCode(md).matchAll(/^#{1,6}\s+(.+)$/gm), (m) => slugifyHeading(m[1])));
}
function extractMarkdownLinks(md) {
  return Array.from(stripFencedCode(md).matchAll(/\[([^\]]+)\]\(([^)\s]+)\)/g), (m) => {
    const [file, fragment = ''] = m[2].split('#');
    return { label: m[1], target: m[2], file, fragment };
  });
}
function extractCapabilitySection(md, capId) {
  const startMatch = new RegExp(`^### \`${capId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\` \\((?:read|write)\\)$`, 'm').exec(md);
  if (!startMatch) return null;
  const rest = md.slice(startMatch.index + startMatch[0].length);
  const nextHeading = /\n#{2,3}\s+/.exec(rest);
  return startMatch[0] + (nextHeading ? rest.slice(0, nextHeading.index) : rest);
}
async function runValidatedDocSnippet(code, sourceLabel) {
  parseJs(`async function __docExample(mc) {\n${code}\n}`, { ecmaVersion: 'latest', sourceType: 'script' });
  const calls = [];
  const mcProxy = new Proxy({}, {
    get(_target, prop) {
      if (typeof prop !== 'string') return undefined;
      return async (args) => {
        const capId = `mc.${prop}`;
        assert.ok(getCapability(capId), `${sourceLabel}: unknown capability ${capId}`);
        const validated = validateCapabilityArgs(capId, args);
        calls.push({ capId, validated });
        if (capId === 'mc.use' && validated.want?.window) return { status: 'ok', effects: 'confirmed', window: { id: 2 } };
        if (capId === 'mc.observe' && validated.what === 'window') {
          return { id: 2, isPlayerInventory: false, windowGeneration: 1, playerSlots: [{ name: 'raw_iron', count: 12, windowSlot: 30 }] };
        }
        return { status: 'ok', effects: 'confirmed' };
      };
    },
  });
  await new Function('mc', `return (async () => {\n${code}\n})();`)(mcProxy);
  return calls;
}

test('MCP tools expose 9 resident schemas within budget, generated docs stay aligned, and installPlugin prunes stale V4 docs', async (t) => {
  assert.deepEqual(MCP_TOOL_NAMES, ['status', 'connect', 'disconnect', 'say', 'get_events', 'run_script', 'stop', 'memory', 'blueprint']);
  assert.equal(MCP_TOOLS.length, 9);
  assert.ok(Buffer.byteLength(JSON.stringify(MCP_TOOLS)) <= 6144);
  assert.equal(getMcpTool('run_script')?.name, 'run_script');
  for (const badName of ['missing', '__proto__', null, 42]) assert.equal(getMcpTool(badName), null);

  const getEvents = getMcpTool('get_events').inputSchema;
  assert.deepEqual(Object.keys(getEvents.properties).sort(), [
    'ack_final_seq', 'ack_job_id', 'after', 'full_state', 'limit', 'state_rev', 'wait_mode', 'wait_s',
  ]);
  assert.deepEqual(getEvents.properties.wait_mode.enum, ['attention']);

  const rs = getMcpTool('run_script').inputSchema;
  assert.deepEqual(rs.required, ['request_id']);
  assert.deepEqual(Object.keys(rs.properties).sort(), [
    'code', 'full_state', 'intent', 'params', 'pipeline', 'playbook', 'processed_after', 'queue', 'queue_mode', 'reason', 'replace_job_id', 'request_id', 'state_rev', 'sync_wait_ms', 'version',
  ]);
  assert.deepEqual(rs.oneOf.map(({ required }) => required), [['playbook'], ['code'], ['pipeline'], ['queue']]);
  assert.deepEqual(rs.properties.pipeline.properties.op.enum, ['start', 'append', 'revise', 'resume']);
  assert.deepEqual(rs.properties.playbook.enum, PLAYBOOK_IDS);
  assert.equal(rs.properties.params.additionalProperties, true);
  assert.equal(rs.properties.version.default, 1);
  assert.equal(rs.properties.full_state.default, false);

  const docs = renderApiDocFiles();
  assert.equal(API_DOC_FILES.length, 7);
  assert.deepEqual(Object.keys(docs).sort(), [...API_DOC_FILES].sort());
  assert.deepEqual(renderApiDocFiles(), docs, 'renderApiDocFiles must be idempotent');
  assert.ok(Buffer.byteLength(docs['playbooks-index.md'], 'utf8') <= 4096);
  for (const pbId of PLAYBOOK_IDS) assert.ok(docs['playbooks-index.md'].includes(`\`${pbId}\``));
  assert.ok(docs['playbooks-index.md'].includes('`400` writes + `1600` reads'));
  assert.ok(docs['playbooks-index.md'].includes('api-index.md'));
  assert.equal(docs['api.md'], renderApiDocs());

  const extractIds = (md) => Array.from(md.matchAll(/^### `(mc\.[^`]+)`/gm), (m) => m[1]);
  assert.equal(extractIds(docs['api.md']).length, 13);

  // Short navigation index constraints: concise, no inline capability blocks, retains core rules
  const indexMd = docs['api-index.md'];
  assert.ok(Buffer.byteLength(indexMd, 'utf8') <= 4096, `api-index.md should stay a short index (<=4096B), got ${Buffer.byteLength(indexMd, 'utf8')}`);
  assert.equal(extractIds(indexMd).length, 0, 'api-index.md must not inline full capability sections');
  for (const coreRule of [
    'max `400` calls/script', '`20` min wall', '`6` s sync window', '`5` `mc.say`/script', '`5000` ms',
    '`Pos` = `{ x, y, z }` (int)', '`Point` = `{ x, y, z }` (float)', 'lib.helpers.classifyReceipt(receipt)',
    'effects: "unknown"', 'never auto-replay', '[Full API reference (13)](api.md)',
  ]) {
    assert.ok(indexMd.includes(coreRule), `api-index.md missing core rule: ${coreRule}`);
  }

  // Every markdown link & heading anchor from index and domain docs must resolve
  const headingSlugsByFile = Object.fromEntries(API_DOC_FILES.map((file) => [file, extractHeadingSlugs(docs[file])]));
  const domainFiles = CAPABILITY_DOMAINS.map((d) => `${d}.md`);
  for (const srcFile of ['api-index.md', ...domainFiles]) {
    const links = extractMarkdownLinks(docs[srcFile]);
    assert.ok(links.length > 0, `${srcFile} should contain navigation links`);
    for (const link of links) {
      assert.ok(Object.hasOwn(docs, link.file), `${srcFile} links to missing doc: ${link.target}`);
      if (link.fragment) assert.ok(headingSlugsByFile[link.file].has(link.fragment), `${srcFile} broken anchor: ${link.target}`);
    }
  }

  // Unique domain ownership & direct reachability from api-index.md to full params/returns
  const ownerByCap = new Map();
  for (const file of domainFiles) {
    assert.ok(indexMd.includes(`](${file})`), `api-index.md missing domain link to ${file}`);
    for (const id of extractIds(docs[file])) {
      assert.equal(ownerByCap.has(id), false, `Duplicate primitive ${id} across domain docs`);
      ownerByCap.set(id, file);
    }
  }
  assert.equal(ownerByCap.size, SCRIPT_CAPABILITIES.length);
  for (const cap of SCRIPT_CAPABILITIES) {
    const expectedFile = `${cap.domain}.md`;
    assert.equal(ownerByCap.get(cap.id), expectedFile, `${cap.id} owned by wrong domain doc`);
    assert.ok(indexMd.includes(`[\`${cap.id}\`](${expectedFile}#${slugifyHeading(`${cap.id} (${cap.kind})`)})`), `api-index.md missing direct link for ${cap.id}`);
    for (const targetFile of [expectedFile, 'api.md']) {
      const section = extractCapabilitySection(docs[targetFile], cap.id);
      assert.ok(section && section.includes(cap.signature) && section.includes(cap.summary) && section.includes(`- Returns: \`${cap.returns}\``), `${targetFile} incomplete for ${cap.id}`);
      for (const param of cap.params) assert.ok(section.includes(`- \`${param.name}\``), `${targetFile} missing param ${param.name} for ${cap.id}`);
    }
  }

  // Previously-inline nested schemas, MCP tools, and error code meanings are reachable via links
  const indexTargets = new Set(extractMarkdownLinks(indexMd).map((l) => l.target));
  for (const t of ['api.md', 'api.md#nested-schemas', 'api.md#canonical-js-examples', 'api.md#mcp-tools', 'api.md#error-codes']) {
    assert.ok(indexTargets.has(t), `api-index.md missing link target ${t}`);
  }
  for (const token of [
    'Snapshot', 'loadedChunkRadius', 'potionEffects', 'BlocksResult', 'BoxResult', 'ScanAroundResult',
    'WindowSnapshot', 'ContainersResult', 'FindResult', 'pos: { x, y, z }, distance', '#ores',
  ]) {
    assert.ok(docs['sense.md'].includes(token) && docs['api.md'].includes(token), `Missing nested schema token ${token}`);
  }
  for (const file of ['sense.md', 'api.md', 'api-index.md']) {
    assert.equal(docs[file].includes('distance, x, y, z, properties?'), false, `${file} contains stale FindResult shape`);
  }
  for (const token of ['portalFrame', 'ItemRef', 'PrepStep', 'fluidSource']) {
    assert.ok(docs['act.md'].includes(token) && docs['api.md'].includes(token), `Missing act token ${token}`);
  }
  for (const token of ['WindowSnapshot', 'windowSlot', 'changedSlots', 'ItemRef']) {
    assert.ok(docs['items.md'].includes(token), `items.md missing ${token}`);
  }
  for (const tool of MCP_TOOLS) assert.ok(docs['api.md'].includes(`| \`${tool.name}\` |`), `api.md missing MCP tool ${tool.name}`);
  for (const code of Object.keys(ERROR_CODES)) {
    const rowMatch = new RegExp(`^\\| \`${code}\` \\| ([^|\\n]+?) \\|$`, 'm').exec(docs['api.md']);
    assert.ok(rowMatch && rowMatch[1].trim().length >= 8, `api.md missing meaning for error code ${code}`);
  }

  // All quick examples in api-index.md and fenced JS examples in domain docs & api.md pass real contract validation
  const quickExampleMatches = Array.from(indexMd.matchAll(/\|\s*`(mc\.[a-z]+\([^`]+\))`\s*\|$/gm), (m) => m[1]);
  assert.equal(quickExampleMatches.length, domainFiles.length, 'api-index.md must provide 1 quick example per domain');
  for (const expr of quickExampleMatches) {
    assert.equal((await runValidatedDocSnippet(`await ${expr};`, 'api-index.md quick example')).length, 1);
  }
  const domainValidatedCaps = new Set();
  for (const file of [...domainFiles, 'api.md']) {
    const blocks = Array.from(docs[file].matchAll(/```js\n([\s\S]*?)```/g), (m) => m[1]);
    assert.ok(blocks.length >= 1, `${file} must include at least one JS example block`);
    for (const [idx, block] of blocks.entries()) {
      const calls = await runValidatedDocSnippet(block, `${file}#example-${idx + 1}`);
      assert.ok(calls.length >= 1, `${file}#example-${idx + 1} must invoke at least one mc.* primitive`);
      if (file !== 'api.md') for (const c of calls) domainValidatedCaps.add(c.capId);
    }
  }
  assert.equal(domainValidatedCaps.size, SCRIPT_CAPABILITIES.length, 'Domain examples must cover all 13 mc.* primitives');

  for (const file of API_DOC_FILES) {
    const committed = readFileSync(new URL(`../../plugin/skills/play-minecraft/references/${file}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    assert.equal(committed, docs[file], `${file} drift`);
  }

  const agentsText = readFileSync(new URL('../../plugin/rules/AGENTS.md', import.meta.url), 'utf8');
  assert.equal(agentsText.startsWith('---'), false);
  assert.ok(Buffer.byteLength(agentsText, 'utf8') <= 4096);
  assert.ok(agentsText.includes('playbooks-index.md') && agentsText.includes('api-index.md'));

  const dir = makeTempDir(t, 'gemini-ovo-install-');
  const target = join(dir, 'plugin');
  const refsDir = join(target, 'skills/play-minecraft/references');
  mkdirSync(refsDir, { recursive: true });
  for (const stale of ['build.md', 'combat.md', 'furnace.md']) writeFileSync(join(refsDir, stale), '# stale\n', 'utf8');
  writeFileSync(join(refsDir, 'my-survival-notes.md'), '# custom\n', 'utf8');
  await installPlugin({ target, createProfiles: false });
  for (const stale of ['build.md', 'combat.md', 'furnace.md']) assert.equal(existsSync(join(refsDir, stale)), false);
  assert.equal(readFileSync(join(refsDir, 'my-survival-notes.md'), 'utf8'), '# custom\n');
  for (const docFile of [...API_DOC_FILES, 'companion.md']) assert.equal(existsSync(join(refsDir, docFile)), true);
  for (const docFile of API_DOC_FILES) {
    assert.equal(readFileSync(join(refsDir, docFile), 'utf8').replace(/\r\n/g, '\n'), docs[docFile], `installed ${docFile} mismatch`);
  }
  const env = JSON.parse(readFileSync(join(target, 'mcp_config.json'), 'utf8')).mcpServers['gemini-ovo'].env;
  assert.deepEqual(
    [env.GEMINI_OVO_DESKTOP_COMPACT, env.GEMINI_OVO_DAEMON_HOST, env.GEMINI_OVO_DAEMON_PORT],
    ['1', '127.0.0.1', '38471']
  );
});

test('13 orthogonal V5 capabilities enforce API_VERSION 2.0.0, prototype/V4 rejection, and zero-arg defaults', () => {
  assert.equal(API_VERSION, '2.0.0');
  const expected = [
    'mc.observe', 'mc.find', 'mc.wait', 'mc.look', 'mc.control', 'mc.move',
    'mc.equip', 'mc.use', 'mc.dig', 'mc.attack', 'mc.drop', 'mc.window', 'mc.say',
  ];
  assert.deepEqual(SCRIPT_CAPABILITIES.map((c) => c.id), expected);
  for (const id of expected) assert.equal(id.slice(3).includes('.'), false);
  for (const id of ['mc.observe', 'mc.find', 'mc.wait', 'mc.say']) assert.equal(getCapability(id).kind, 'read');
  for (const id of ['mc.look', 'mc.control', 'mc.move', 'mc.equip', 'mc.use', 'mc.dig', 'mc.attack', 'mc.drop', 'mc.window']) {
    assert.equal(getCapability(id).kind, 'write');
  }
  assert.match(getCapability('mc.observe').returns, /\bBoxResult\b/);
  assert.match(getCapability('mc.observe').returns, /\bWindowSnapshot\b/);
  assert.match(getCapability('mc.find').params.find((p) => p.name === 'name').description, /#beds/);
  assert.equal(getCapability('mc.find').params.find((p) => p.name === 'exposedOnly').type, 'boolean|"open_face"|"open_air"');
  assert.match(getCapability('mc.use').signature, /"tap"\|"hold"\|"release"\|"cancel"\|"fire"/);
  assert.match(getCapability('mc.attack').signature, /mode\?:\s*"melee"\|"ranged"\|"auto"/);
  assert.equal(getCapability('mc.attack').params.find((p) => p.name === 'mode').default, 'melee');

  for (const id of ['mc.observe', 'mc.wait', 'mc.attack']) {
    assert.match(getCapability(id).signature, /\(opts\?: \{/);
    assert.deepEqual(validateCapabilityArgs(id), validateCapabilityArgs(id, {}));
    assert.throws(() => validateCapabilityArgs(id, null), { code: ERROR_CODES.BAD_ARGUMENT });
  }
  for (const badId of [
    'toString', 'constructor', '__proto__', 'valueOf', 'mc.cheat.give', 'mc.social.say',
    'mc.harvest.logs', 'mc.harvest.vein', 'mc.make.craftTree', 'mc.furnace.start', 'mc.furnace.collect',
    'mc.build.shelter', 'mc.inventory.manage', 'mc.storage.transfer', 'mc.move.to', 'mc.place', 'mc.gather',
  ]) {
    assert.equal(getCapability(badId), null);
    assert.throws(() => validateCapabilityArgs(badId, {}), { code: ERROR_CODES.API_UNKNOWN });
  }
});

test('validateCapabilityArgs validates sense, movement, combat, interaction, inventory, chat, and world bounds', () => {
  const p0 = { x: 0, y: 64, z: 0 };
  const p1 = { x: 1, y: 64, z: 0 };
  const max128 = Array.from({ length: 128 }, (_, i) => ({ x: i, y: 64, z: 0 }));

  // mc.observe
  assert.deepEqual(validateCapabilityArgs('mc.observe', {}), { what: 'state' });
  assert.equal(validateCapabilityArgs('mc.observe', { what: 'blocks', positions: max128, includeProps: true }).positions.length, 128);
  assert.deepEqual(validateCapabilityArgs('mc.observe', { what: 'box', min: p0, max: { x: 7, y: 71, z: 7 }, includeProps: true }), {
    what: 'box', min: p0, max: { x: 7, y: 71, z: 7 }, includeProps: true,
  });
  assert.equal(validateCapabilityArgs('mc.observe', { what: 'scan', radius: 48 }).radius, 48);
  for (const opts of [{ what: 'containers' }, { what: 'containers', radius: 1 }, { what: 'containers', radius: 64 }]) {
    assert.deepEqual(validateCapabilityArgs('mc.observe', opts), opts);
  }
  for (const bad of [
    { what: 'blocks' }, { what: 'blocks', positions: [] }, { what: 'blocks', positions: '1,64,0' },
    { what: 'blocks', positions: [...max128, { x: 128, y: 64, z: 0 }] },
    { what: 'blocks', positions: [p1, p1] }, { what: 'blocks', positions: [{ x: 1, y: 64.5, z: 0 }] },
    { what: 'blocks', positions: [{ ...p1, extra: 1 }] }, { what: 'blocks', positions: [p1], radius: 4 },
    { what: 'box' }, { what: 'box', min: { x: 2, y: 64, z: 0 }, max: p1 },
    { what: 'box', min: { x: 0, y: 0, z: 0 }, max: { x: 16, y: 16, z: 16 } },
    { what: 'state', radius: 4 }, { what: 'state', includeProps: true }, { what: 'scan', radius: 49 },
    { what: 'containers', radius: 0 }, { what: 'containers', radius: 65 }, { what: 'containers', radius: 1.5 },
    { what: 'containers', includeProps: true },
  ]) {
    assert.throws(() => validateCapabilityArgs('mc.observe', bad), { code: ERROR_CODES.BAD_ARGUMENT });
  }

  // mc.find
  assert.deepEqual(validateCapabilityArgs('mc.find', { kind: 'blocks', name: '#beds' }), {
    kind: 'blocks', name: '#beds', radius: 24, limit: 16, exposedOnly: false, useTable: true,
  });
  assert.deepEqual(validateCapabilityArgs('mc.find', {
    kind: 'blocks', names: ['#ores', 'ancient_debris'], radius: 96, limit: 128, yMin: -64, yMax: 32,
    props: { level: 0 }, cluster: true, exposedOnly: 'open_face', origin: { x: 30_000_000, y: 2048, z: -30_000_000 },
  }), {
    kind: 'blocks', names: ['#ores', 'ancient_debris'], radius: 96, limit: 128, exposedOnly: 'open_face', useTable: true,
    yMin: -64, yMax: 32, props: { level: 0 }, cluster: true, origin: { x: 30_000_000, y: 2048, z: -30_000_000 },
  });
  assert.equal(validateCapabilityArgs('mc.find', { kind: 'entities', category: 'hostile', limit: 128, username: 'x'.repeat(64) }).username.length, 64);
  for (const bad of [
    {}, { kind: 'blocks' }, { kind: 'blocks', name: 'stone', names: ['stone'] }, { kind: 'blocks', names: [] },
    { kind: 'blocks', names: ['#bad-tag'] }, { kind: 'blocks', name: 'stone', radius: 0 }, { kind: 'blocks', name: 'stone', radius: 97 },
    { kind: 'blocks', name: 'stone', yMin: 20, yMax: 10 }, { kind: 'blocks', name: 'stone', props: {} },
    { kind: 'blocks', name: 'stone', exposedOnly: 'open' }, { kind: 'blocks', name: 'stone', username: 'Steve' },
    { kind: 'entities', limit: 129 }, { kind: 'entities', names: ['zombie'] }, { kind: 'entities', category: 'neutral' },
    { kind: 'entities', cluster: true }, { kind: 'entities', username: '' }, { kind: 'entities', username: 'x'.repeat(65) },
  ]) {
    assert.throws(() => validateCapabilityArgs('mc.find', bad), { code: ERROR_CODES.BAD_ARGUMENT });
  }

  // mc.move
  const near = validateCapabilityArgs('mc.move', { near: p1 });
  assert.deepEqual([near.range, near.maxBreak, near.maxPlace], [3, 16, 16]);
  assert.equal(validateCapabilityArgs('mc.move', { to: { x: 0, y: -128, z: 0 } }).range, 1.5);
  for (const [budget, b, p] of [[{}, 0, 0], [{ maxBreak: 1, maxPlace: 0 }, 1, 0], [{ maxBreak: 2, maxPlace: 1 }, 2, 1]]) {
    const m = validateCapabilityArgs('mc.move', { to: p1, route: 'safe', ...budget });
    assert.deepEqual([m.maxBreak, m.maxPlace], [b, p]);
  }
  const wild = validateCapabilityArgs('mc.move', {
    to: p1, maxBreak: 128, maxPlace: 64, allowParkour: true, allowLongParkour: true, allowBridge: true, allowPillar: true,
    leash: { pos: p0, radius: 256 },
  });
  assert.deepEqual([wild.maxBreak, wild.allowBridge, wild.leash.radius], [128, true, 256]);
  assert.equal(validateCapabilityArgs('mc.move', { to: p1, leash: { pos: p0, radius: 0.5 } }).leash.radius, 0.5);
  for (const bad of [
    { to: p1, near: p0 }, { to: p1, route: 'safe', maxBreak: 3 }, { to: p1, route: 'safe', maxPlace: 2 },
    { to: p1, route: 'safe', allowBridge: true }, { to: p1, route: 'safe', allowPillar: true },
    { to: p1, maxBreak: 129 }, { to: p1, maxPlace: 65 }, { to: p1, leash: null },
    { to: p1, leash: { pos: p0, radius: 0.4 } }, { to: p1, leash: { pos: p0, radius: 256.1 } },
    { to: p1, leash: { pos: p0, radius: 8, extra: true } },
  ]) {
    assert.throws(() => validateCapabilityArgs('mc.move', bad), { code: ERROR_CODES.BAD_ARGUMENT });
  }

  // mc.use, mc.dig, mc.equip, mc.look, mc.control, mc.window
  assert.deepEqual(validateCapabilityArgs('mc.use', { via: 'held', held: 'bow', gesture: 'fire', aim: { entityId: 7 } }), {
    via: 'held', hand: 'main', gesture: 'fire', holdMs: 0, timeoutMs: 1500, held: 'bow', aim: { entityId: 7 },
  });
  const portal = validateCapabilityArgs('mc.use', {
    via: 'block', held: 'flint_and_steel', posture: 'sneak',
    aim: { pos: p1, normal: { x: 0, y: 1, z: 0 } },
    want: { portalFrame: Array.from({ length: 14 }, (_, i) => ({ x: i, y: 64, z: 0 })), props: { lit: true }, window: false },
  });
  assert.deepEqual([portal.posture, portal.want.portalFrame.length], ['sneak', 14]);
  for (const bad of [
    { via: 'held', posture: 'crouch' }, { via: 'block' }, { via: 'entity', aim: {} },
    { via: 'block', gesture: 'hold', aim: { pos: p0 } }, { via: 'block', gesture: 'fire', aim: { pos: p0 } },
    { via: 'entity', gesture: 'cancel', aim: { entityId: 7 } }, { via: 'held', gesture: 'shoot' },
  ]) {
    assert.throws(() => validateCapabilityArgs('mc.use', bad), { code: ERROR_CODES.BAD_ARGUMENT });
  }

  assert.deepEqual(validateCapabilityArgs('mc.dig', { pos: p1, collect: true, autoApproach: false }), {
    pos: p1, requireDrops: false, collect: true, autoApproach: false, timeoutMs: 30000,
  });
  for (const bad of [{ pos: { x: 0.5, y: 64, z: 0 } }, { pos: p1, collect: 'yes' }, { pos: p1, autoApproach: 1 }]) {
    assert.throws(() => validateCapabilityArgs('mc.dig', bad), { code: ERROR_CODES.BAD_ARGUMENT });
  }

  assert.deepEqual(validateCapabilityArgs('mc.equip', { item: 'shield', destination: 'offhand' }), { item: 'shield', destination: 'off-hand' });
  assert.deepEqual(validateCapabilityArgs('mc.equip', { slot: 36, destination: 'hand' }), { slot: 36, destination: 'hand' });
  for (const bad of [{}, { slot: 46 }]) assert.throws(() => validateCapabilityArgs('mc.equip', bad), { code: ERROR_CODES.BAD_ARGUMENT });

  assert.deepEqual(validateCapabilityArgs('mc.look', { to: { x: 0, y: 2048, z: 0 }, instant: false }), { to: { x: 0, y: 2048, z: 0 }, instant: false });
  assert.deepEqual(validateCapabilityArgs('mc.look', { entityId: 7 }), { entityId: 7 });
  assert.deepEqual(validateCapabilityArgs('mc.look', { yaw: 0 }), { yaw: 0 });
  assert.deepEqual(validateCapabilityArgs('mc.look', { pitch: -0.5 }), { pitch: -0.5 });
  for (const bad of [{}, { to: p1, entityId: 7 }, { yaw: 0, entityId: 7 }, { to: p1, instant: 'no' }]) {
    assert.throws(() => validateCapabilityArgs('mc.look', bad), { code: ERROR_CODES.BAD_ARGUMENT });
  }

  assert.deepEqual(validateCapabilityArgs('mc.control', { action: 'sneak' }), { action: 'sneak', active: true, durationMs: 250 });
  assert.equal(validateCapabilityArgs('mc.window', { action: 'close' }).action, 'close');
  for (const bad of [{ action: 'click' }, { action: 'move', from: 10, to: 10 }, { action: 'craft' }]) {
    assert.throws(() => validateCapabilityArgs('mc.window', bad), { code: ERROR_CODES.BAD_ARGUMENT });
  }

  // mc.attack
  assert.deepEqual(validateCapabilityArgs('mc.attack', {}), { radius: 12, maxHits: 4, timeoutMs: 15000 });
  for (const mode of ['melee', 'ranged', 'auto']) {
    assert.equal(validateCapabilityArgs('mc.attack', { target: 'skeleton', mode, radius: 32, maxHits: 8, timeoutMs: 10000 }).mode, mode);
  }
  for (const bad of [{ entityId: 0 }, { radius: 0 }, { radius: 33 }, { maxHits: 0 }, { maxHits: 13 }, { timeoutMs: 500 }, { mode: 'bow' }, { extra: 1 }]) {
    assert.throws(() => validateCapabilityArgs('mc.attack', bad), { code: ERROR_CODES.BAD_ARGUMENT });
  }
  for (const player of ['player', 'minecraft:player', ' player ']) {
    assert.throws(() => validateCapabilityArgs('mc.attack', { target: player }), { code: ERROR_CODES.POLICY_DENIED });
  }

  // mc.drop & mc.say
  assert.deepEqual(validateCapabilityArgs('mc.drop', { item: 'diamond_pickaxe', toPlayer: 'Alex_2', allowKeepItem: true }), {
    item: 'diamond_pickaxe', count: 1, toPlayer: 'Alex_2', allowKeepItem: true,
  });
  assert.deepEqual(validateCapabilityArgs('mc.drop', { auto: true, keepItems: ['cobblestone', 'minecraft:dirt'], avoidHeading: { x: 1, z: 0 } }), {
    auto: true, keepItems: ['cobblestone', 'dirt'], avoidHeading: { x: 1, z: 0 },
  });
  for (const bad of [
    { auto: true, keepItems: [''] }, { auto: true, avoidHeading: { x: 0, z: 0 } }, { auto: true, avoidHeading: { x: 1, z: 0, y: 0 } },
    { item: 'diamond_pickaxe', toPlayer: 'Alex', allowKeepItem: 'yes' }, { item: 'iron_ingot', toPlayer: 'a-b' },
    { item: 'iron_ingot', toPlayer: 'a'.repeat(17) }, { item: 'Iron' }, { item: 'iron_ingot', count: 65 }, { item: 'iron_ingot', slot: 45 },
  ]) {
    assert.throws(() => validateCapabilityArgs('mc.drop', bad), { code: ERROR_CODES.BAD_ARGUMENT });
  }

  assert.deepEqual(validateCapabilityArgs('mc.say', { text: '  找到铁矿了  ' }), { text: '找到铁矿了' });
  for (const bad of [{}, { text: '' }, { text: '   ' }, { text: 123 }, { text: 'a'.repeat(201) }, { text: 'a\nb' }, { text: 'a\tb' }, { text: '§cX' }, { text: ' /give' }, { text: 'ok', extra: 1 }]) {
    assert.throws(() => validateCapabilityArgs('mc.say', bad), { code: ERROR_CODES.BAD_ARGUMENT });
  }

  // World coordinate bounds & itemRef/prep validators
  for (const badPt of [{ x: 1e16, y: 64, z: 0 }, { x: 30_000_001, y: 64, z: 0 }, { x: 0, y: -30_000_001, z: 0 }, { x: 0, y: 64, z: -30_000_001 }]) {
    assert.throws(() => validateCapabilityArgs('mc.find', { kind: 'blocks', name: 'stone', origin: badPt }), { code: ERROR_CODES.BAD_ARGUMENT });
    assert.throws(() => validateCapabilityArgs('mc.move', { to: badPt }), { code: ERROR_CODES.BAD_ARGUMENT });
    assert.throws(() => validateCapabilityArgs('mc.look', { to: badPt }), { code: ERROR_CODES.BAD_ARGUMENT });
    assert.throws(() => validateCapabilityArgs('mc.use', { via: 'held', aim: { point: badPt } }), { code: ERROR_CODES.BAD_ARGUMENT });
  }

  const ref = assertItemRef({ epoch: 1, containerRev: 2, windowId: 0, slot: 36, itemId: 'minecraft:iron_sword', durability: 200, enchantSig: 'sharp:2', nbtHash: 'abc' });
  assert.equal(ref.itemId, 'iron_sword');
  assert.equal(assertItemRef({ epoch: 0, containerRev: 0, slot: 0, itemId: 'shield', durability: null }).durability, null);
  for (const badRef of [
    { epoch: -1, containerRev: 0, slot: 0, itemId: 'stick' },
    { epoch: 1, containerRev: 0, slot: 91, itemId: 'stick' },
    { epoch: 1, containerRev: 0, slot: 0, itemId: 'stick', enchantSig: 'a'.repeat(257) },
    { epoch: 1, containerRev: 0, slot: 0, itemId: 'stick', nbtHash: 'a'.repeat(65) },
  ]) {
    assert.throws(() => assertItemRef(badRef), { code: ERROR_CODES.BAD_ARGUMENT });
  }
  const steps = assertPrepSteps([
    { op: 'equip', itemRef: ref, destination: 'hand' },
    { op: 'offhand', item: 'shield' },
    { op: 'shield' },
    { op: 'aim', entityId: 5, pos: p0, point: p1 },
  ]);
  assert.deepEqual(steps.map((s) => s.op), ['equip', 'offhand', 'shield', 'aim']);
  assert.deepEqual([steps[1].destination, steps[2].active], ['off-hand', true]);
  for (const badPrep of [[], [{ op: 'equip' }], [{ op: 'aim' }], [{ op: 'shield', active: 'yes' }], [{ op: 'bad' }]]) {
    assert.throws(() => assertPrepSteps(badPrep), { code: ERROR_CODES.BAD_ARGUMENT });
  }
});

test('Playbooks, normalizeRunScriptInvocation, and pipeline $ref validation enforce strict schemas and canonical keys', () => {
  assert.deepEqual(
    [LIMITS.RUN_SCRIPT_MAX_API_CALLS, LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_WRITE_CALLS, LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_READ_CALLS, LIMITS.RETURNED_MAX_CHARS, LIMITS.RETURNED_INLINE_MAX_CHARS],
    [400, 400, 1600, 32_768, 2_400]
  );
  assert.deepEqual(PLAYBOOK_IDS, ['survey', 'gather', 'travel', 'transfer', 'sustain', 'produce', 'place', 'tend']);
  assert.ok([PLAYBOOK_CATALOG, PLAYBOOK_SPECS, PLAYBOOK_VALIDATORS, CONTRACT_PARAM_KEYS].every(Object.isFrozen));
  for (const spec of PLAYBOOK_CATALOG) {
    assert.ok(Object.isFrozen(spec) && Object.isFrozen(spec.paramsSchema) && Object.isFrozen(spec.defaults));
    assert.equal(spec.version, 1);
    assert.equal(spec.example.playbook, spec.id);
    assert.equal(getPlaybookSpec(spec.id), spec);
  }
  for (const bad of ['unknown', '', '__proto__', 'constructor', null, 123]) assert.equal(getPlaybookSpec(bad), null);

  for (const badCall of [
    null, [], 'survey', {}, { request_id: 'r1' }, { steps: [] }, { code: '' }, { code: '  ' },
    { code: 'return 1', playbook: 'survey' }, { code: 'return 1', params: {} }, { code: 'return 1', version: 1 },
    { playbook: 'unknown' }, { playbook: '__proto__' }, { playbook: 'survey', version: 2 },
    { playbook: 'survey', params: null }, { playbook: 'survey', params: { unknownKey: 1 } },
  ]) {
    assert.throws(() => normalizeRunScriptInvocation(badCall), { code: ERROR_CODES.BAD_ARGUMENT });
  }
  assert.deepEqual(normalizeRunScriptInvocation({ code: 'return 42' }), { mode: 'code', code: 'return 42', keyParts: ['code', 'return 42'] });
  const prodA = normalizeRunScriptInvocation({ playbook: 'produce', params: { count: 4, item: 'minecraft:torch' } });
  const prodB = normalizeRunScriptInvocation({ playbook: 'produce', version: 1, params: { useTable: true, item: 'torch', method: 'auto', count: 4 } });
  assert.deepEqual(prodA, prodB);
  assert.deepEqual(prodA.keyParts, ['playbook', 'produce', 1, '{"count":4,"item":"torch","method":"auto","useTable":true}']);

  // All 8 playbooks + aliases + Decision A2 sustain bounds + avoidHeading normalization
  assert.deepEqual(validatePlaybookParams('survey', { targets: ['#ores', 'coal_ore'], radius: 32, yMin: -64, yMax: 16, cluster: true, avoidHazards: true }).targets, ['#ores', 'coal_ore']);
  assert.equal(validatePlaybookParams('survey', { kind: 'entities', category: 'hostile', checkHazards: true, includeScan: true, exposedOnly: 'open_face' }).avoidHazards, true);
  assert.deepEqual(validatePlaybookParams('gather', { block: 'oak_log', count: 6, allowToolCraft: true, allowDiamondCraft: false, silent: true }), {
    block: 'oak_log', count: 6, radius: 48, collectDrops: true, allowToolCraft: true, allowDiamondCraft: false, silent: true,
  });
  assert.deepEqual(normalizeRunScriptInvocation({ playbook: 'gather', params: { item: 'oak_log' } }).params, { collectDrops: true, item: 'oak_log', net_gain: 16, radius: 48 });
  assert.equal(validatePlaybookParams('gather', { items: ['#ores', 'iron_ore'], net_gain: 12, anchor: { x: 1, y: 64, z: 2 }, maxBreakBudget: 64 }).maxBreakBudget, 64);
  assert.deepEqual(normalizeRunScriptInvocation({ playbook: 'travel', params: { entityId: 7, anchor: { x: 0, y: 64, z: 0 }, follow: true, leash: 16, route: 'safe' } }).params, {
    anchor: { x: 0, y: 64, z: 0 }, entityId: 7, follow: true, leash: 16, range: 2, route: 'safe',
  });
  assert.equal(validatePlaybookParams('travel', { mode: 'entity', player: 'Alex', steps: 4, segmentDist: 16, maxBreak: 8, allowBridge: true }).player, 'Alex');
  assert.deepEqual(validatePlaybookParams('transfer', { mode: 'give', player: 'Alex', item: 'bread', count: 4, freeSlots: 2, pos: { x: 1, y: 64, z: 2 } }), {
    mode: 'give', toPlayer: 'Alex', item: 'bread', count: 4, minEmptySlots: 2, chestPos: { x: 1, y: 64, z: 2 },
  });
  assert.deepEqual(
    validatePlaybookParams('transfer', { mode: 'give', toPlayer: 'Steve', items: ['iron_ingot', { item: 'torch', count: 16 }], keepItems: ['diamond_pickaxe'], avoidHeading: { x: 1, z: 0 } }).items,
    ['iron_ingot', { item: 'torch', count: 16 }]
  );
  assert.equal(validatePlaybookParams('transfer', { mode: 'stash', chest: { x: 2, y: 64, z: 3 }, strictCount: true, silent: true }).chestPos.x, 2);
  for (const [heading, expected] of [[0, { x: 0, z: -1 }], [{ yaw: 0 }, { x: 0, z: -1 }], [{ dx: 1, dz: -0 }, { x: 1, z: 0 }]]) {
    const inv = normalizeRunScriptInvocation({ playbook: 'transfer', params: { mode: 'make_room', avoidHeading: heading } });
    assert.deepEqual(inv.params.avoidHeading, expected);
    assert.deepEqual(validateCapabilityArgs('mc.drop', { auto: true, stepAway: true, avoidHeading: inv.params.avoidHeading }).avoidHeading, expected);
  }
  const sustainSpec = getPlaybookSpec('sustain');
  assert.deepEqual([sustainSpec.paramsSchema.maxCrafts.min, sustainSpec.paramsSchema.maxChestPeeks.max, sustainSpec.paramsSchema.chestSearchRadius.max], [0, 3, 20]);
  assert.match(sustainSpec.summary, /shield/i);
  assert.deepEqual(validatePlaybookParams('sustain', { needs: ['tool', 'shield'], tool: 'iron_pickaxe', craftBudget: ['iron_ingot'], torchMin: 16, maxCrafts: 0, maxChestPeeks: 0, chestSearchRadius: 1 }), {
    needs: ['tool', 'shield'], minFood: 14, minHealth: 12, toolItem: 'iron_pickaxe', craftBudget: ['iron_ingot'], torchMin: 16, maxCrafts: 0, maxChestPeeks: 0, chestSearchRadius: 1,
  });
  assert.deepEqual(validatePlaybookParams('produce', { method: 'smelt', input: 'raw_iron', output: 'iron_ingot', furnacePos: { x: 3, y: 64, z: 4 }, fuel: 'coal', maxPolls: 10, pollMs: 500 }), {
    count: 1, method: 'smelt', input: 'raw_iron', output: 'iron_ingot', stationPos: { x: 3, y: 64, z: 4 }, fuelItem: 'coal', useTable: true, maxPolls: 10, pollMs: 500,
  });
  assert.equal(validatePlaybookParams('place', { mode: 'ignite', ignitePos: { x: 0, y: 64, z: 0 } }).mode, 'ignite');
  assert.equal(validatePlaybookParams('place', { mode: 'light', radius: 12 }).mode, 'light');
  assert.equal(validatePlaybookParams('place', { block: 'flint_and_steel', clearBeforePlace: false, cells: [{ pos: { x: 1, y: 64, z: 1 }, normal: { x: 0, y: 1, z: 0 }, want: { block: 'fire' }, posture: 'sneak' }] }).cells[0].posture, 'sneak');
  assert.deepEqual(validatePlaybookParams('tend', { target: 'wheat', action: 'replant', replantItem: 'wheat_seeds', limit: 32 }), { action: 'replant', limit: 32, radius: 12, replantItem: 'wheat_seeds', target: 'wheat' });
  assert.deepEqual(validatePlaybookParams('tend', { mode: 'interact_entity', entityName: 'villager', maxActions: 5, silent: true }), {
    action: 'interact_entity', entityName: 'villager', limit: 5, radius: 12, silent: true,
  });

  for (const [pb, badParams] of [
    ['survey', { radius: 97 }], ['survey', { yMin: 10, yMax: 0 }], ['survey', { avoidHazards: true, checkHazards: false }], ['survey', { exposedOnly: 'open' }],
    ['gather', {}], ['gather', { item: 'oak_log', items: ['#logs'] }], ['gather', { item: 'oak_log', target: 8, net_gain: 8 }],
    ['travel', {}], ['travel', { to: { x: 1, y: 64, z: 0 }, route: 'safe', maxBreak: 1 }], ['travel', { to: { x: 1, y: 64, z: 0 }, route: 'safe', allowBridge: true }],
    ['transfer', { mode: 'give' }], ['transfer', { mode: 'make_room', avoidHeading: { x: 0, z: 0 } }], ['transfer', { mode: 'make_room', avoidHeading: { yaw: 0, x: 1, z: 0 } }],
    ['sustain', { maxCrafts: -1 }], ['sustain', { maxChestPeeks: 4 }], ['sustain', { chestSearchRadius: 21 }],
    ['produce', { method: 'craft' }], ['place', { cells: [{ pos: { x: 1, y: 64, z: 1 } }] }], ['tend', { crop: 'wheat', crops: ['carrots'] }],
  ]) {
    assert.throws(() => validatePlaybookParams(pb, badParams), { code: ERROR_CODES.BAD_ARGUMENT }, `${pb}:${JSON.stringify(badParams)}`);
  }

  // Pipeline $ref mapping, expect, tail checks, and invocation ops
  assert.deepEqual(
    mapPipelineRefs({ b: { $ref: 's1.anchor' }, a: [{ $ref: 's1.item' }, 5] }, (id, field) => `${id}:${field}`),
    { a: ['s1:item', 5], b: 's1:anchor' }
  );
  assert.throws(() => mapPipelineRefs({ $ref: 's1.bad' }, () => 1), { code: ERROR_CODES.BAD_ARGUMENT });
  assert.throws(() => mapPipelineRefs({ $ref: 's1.anchor', extra: 1 }, () => 1), { code: ERROR_CODES.BAD_ARGUMENT });

  assert.deepEqual(normalizePipelineExpect({ block: 'minecraft:furnace', pos: { x: 1, y: 64, z: 2 }, props: { lit: true } }), {
    block: 'furnace', pos: { x: 1, y: 64, z: 2 }, props: { lit: true },
  });
  assert.deepEqual(normalizePipelineExpect({ item: { $ref: 's1.item' }, min: 4 }, true), { item: { $ref: 's1.item' }, min: 4 });
  assert.throws(() => normalizePipelineExpect({ item: 'iron_ingot', min: 0 }), { code: ERROR_CODES.BAD_ARGUMENT });

  const started = normalizePipelineInvocation({
    pipeline: {
      op: 'start',
      silent: true,
      steps: [
        { id: 'findOre', playbook: 'survey', params: { radius: 24 } },
        { id: 'goOre', playbook: 'travel', params: { near: { $ref: 'findOre.anchor' } } },
        { id: 'verify', code: 'return 1', inputs: { loc: { $ref: 'findOre.anchor' } }, expect: { item: 'iron_ore', min: 1 } },
      ],
    },
  });
  assert.equal(started.mode, 'pipeline');
  assert.equal(started.command.silent, true);
  assert.deepEqual(started.command.steps[1].refs, ['findOre']);
  assert.deepEqual(started.command.steps[2].expect, { item: 'iron_ore', min: 1 });
  assert.equal(normalizePipelineInvocation({ pipeline: { op: 'append', plan_id: 'p1', expected_rev: 1, steps: [{ id: 's2', playbook: 'sustain' }] } }).command.op, 'append');
  assert.equal(normalizePipelineInvocation({ pipeline: { op: 'revise', plan_id: 'p1', expected_rev: 2, tail: [] } }).command.tail.length, 0);
  assert.equal(normalizePipelineInvocation({ pipeline: { op: 'resume', plan_id: 'p1', expected_rev: 2 } }).command.op, 'resume');

  for (const badPipe of [
    { code: 'x', pipeline: { op: 'start', steps: [] } },
    { pipeline: { op: 'bogus' } },
    { pipeline: { op: 'start', steps: [] } },
    { pipeline: { op: 'start', silent: 'yes', steps: [{ id: 'a', playbook: 'survey' }] } },
    { pipeline: { op: 'resume', plan_id: '', expected_rev: 1 } },
    { pipeline: { op: 'start', steps: [{ id: '1bad', playbook: 'survey' }] } },
    { pipeline: { op: 'start', steps: [{ id: 'a', playbook: 'unknown' }] } },
    { pipeline: { op: 'start', steps: [{ id: 'a', playbook: 'survey' }, { id: 'a', playbook: 'sustain' }] } },
    { pipeline: { op: 'start', steps: [{ id: 'a', playbook: 'travel', params: { near: { $ref: 'later.anchor' } } }] } },
  ]) {
    assert.throws(() => normalizePipelineInvocation(badPipe), { code: ERROR_CODES.BAD_ARGUMENT });
  }
  assert.throws(
    () => checkPipelineTail(Array.from({ length: LIMITS.SCRIPT_PIPELINE_MAX_STEPS }, (_, i) => ({ id: `s${i}` })), [{ id: 'over', refs: [] }]),
    { code: ERROR_CODES.BAD_ARGUMENT }
  );
});

test('Errors, protocol receipts/effects, ShadowRealm preload, log rotation, and secret-store work deterministically', async (t) => {
  // Error normalization
  const ce = new ContractError(ERROR_CODES.OUT_OF_REACH, 'too far', { retryable: true, hint: 'move closer', details: { dist: 8 } });
  assert.deepEqual(normalizeError(ce), { code: 'OUT_OF_REACH', message: 'too far', retryable: true, hint: 'move closer', details: { dist: 8 } });
  assert.deepEqual(normalizeError({ code: 'CUSTOM', message: 'oops', retryable: 1, hint: 'retry', details: 3 }), {
    code: 'CUSTOM', message: 'oops', retryable: true, hint: 'retry', details: 3,
  });
  assert.deepEqual(normalizeError(new Error('boom'), ERROR_CODES.TIMEOUT), { code: 'TIMEOUT', message: 'boom', retryable: false });
  assert.deepEqual(normalizeError(null), { code: 'INTERNAL_ERROR', message: 'Unknown error', retryable: false });

  // Protocol mergeEffects & classifyReceipt
  assert.equal(mergeEffects('confirmed', null, undefined), 'confirmed');
  assert.equal(mergeEffects('confirmed', 'partial'), 'partial');
  assert.equal(mergeEffects('partial', 'unknown', 'confirmed'), 'unknown');

  const dryFence = { reason: 'write_fence', dispatch: 'notSent', effects: 'confirmed' };
  assert.deepEqual(classifyReceipt(dryFence), {
    outcome: 'not_sent', isUnknown: false, isPartial: false, isNotSent: true, isRejected: false, isReflexPause: false, canContinue: true,
  });
  for (const ev of [{ effects: 'unknown' }, { dispatch: 'inDoubt' }, { dispatch: 'sent' }, { hasPendingMutation: true }, { fenced: true }, { fencedCells: [{ x: 0, y: 64, z: 0 }] }]) {
    assert.equal(classifyReceipt({ ...dryFence, ...ev }).outcome, 'unknown');
  }
  assert.equal(classifyReceipt({ reason: 'paused_by_reflex', dispatch: 'notSent' }).outcome, 'paused_by_reflex');
  assert.equal(classifyReceipt({ status: 'rejected', dispatch: 'sent' }).outcome, 'rejected');
  assert.equal(classifyReceipt({ effects: 'partial', dispatch: 'sent' }).outcome, 'partial');
  assert.equal(classifyReceipt({ effects: 'confirmed', confirmed: true, dispatch: 'sent' }).outcome, 'confirmed');
  assert.equal(classifyReceipt({ reason: 'aborted_clean', effects: 'confirmed', dispatch: 'sent' }).outcome, 'confirmed');

  // ShadowRealm preloads identical classifyReceipt
  const runner = new ScriptRunner({ overrideDir: null });
  t.after(() => runner.close());
  const receipts = [dryFence, { ...dryFence, dispatch: 'sent' }];
  const runRes = await runner.run({ includePlaybooks: true, code: `return ${JSON.stringify(receipts)}.map(lib.helpers.classifyReceipt);` });
  assert.equal(runRes.state, 'ok', JSON.stringify(runRes.error));
  assert.deepEqual(runRes.returned, receipts.map(classifyReceipt));

  // log-hygiene
  const dir = makeTempDir(t, 'gemini-ovo-log-');
  const logPath = join(dir, 'daemon.log');
  assert.deepEqual(await rotateLogIfNeeded(logPath), { rotated: false, reason: 'missing' });
  writeFileSync(logPath, 'small', 'utf8');
  assert.deepEqual(await rotateLogIfNeeded(logPath, { maxBytes: 100 }), { rotated: false, size: 5 });
  writeFileSync(`${logPath}.2`, 'old-2', 'utf8');
  writeFileSync(`${logPath}.3`, 'old-3', 'utf8');
  writeFileSync(logPath, 'x'.repeat(120), 'utf8');
  const r1 = await rotateLogIfNeeded(logPath, { maxBytes: 100, keepBackups: 2 });
  assert.deepEqual([r1.rotated, r1.size, existsSync(logPath), existsSync(`${logPath}.3`)], [true, 120, false, false]);
  assert.deepEqual([readFileSync(`${logPath}.1`, 'utf8'), readFileSync(`${logPath}.2`, 'utf8')], ['x'.repeat(120), 'old-2']);
  writeFileSync(logPath, 'y'.repeat(150), 'utf8');
  await rotateLogIfNeeded(logPath, { maxBytes: 100, keepBackups: 2 });
  assert.deepEqual([readFileSync(`${logPath}.1`, 'utf8'), readFileSync(`${logPath}.2`, 'utf8')], ['y'.repeat(150), 'x'.repeat(120)]);
  writeFileSync(logPath, 'z'.repeat(150), 'utf8');
  const rZero = await rotateLogIfNeeded(logPath, { maxBytes: 100, keepBackups: 0 });
  assert.deepEqual([rZero.rotated, rZero.backupPath, existsSync(logPath)], [true, null, false]);

  // secret-store
  assert.equal(isValidSecretHex('a'.repeat(64)), true);
  assert.equal(isValidSecretHex('g'.repeat(64)), false);
  const secretPath = join(dir, 'nested', 'daemon.key');
  const [s1, s2] = await Promise.all([ensureSharedSecret(secretPath), ensureSharedSecret(secretPath)]);
  assert.equal(isValidSecretHex(s1), true);
  assert.equal(s1, s2);
  assert.equal(await ensureSharedSecret(secretPath), s1);
});

test('Item/survival catalogs, block classes, NLP, geometry, survival rules, and 20 seed knowledge cards stay consistent', () => {
  const catalogSrc = readFileSync(new URL('../../dist/contracts/item-catalog.js', import.meta.url), 'utf8');
  assert.doesNotMatch(catalogSrc, /\bimport\b|\brequire\s*\(/);

  // Beds, pickaxes, armor, weapons, stackability, drops, fuels, smelting, zh labels
  assert.equal(ALL_BED_BLOCKS.length, 16);
  assert.ok(ALL_BED_BLOCKS.includes('white_bed') && ALL_BED_BLOCKS.includes('black_bed'));
  assert.deepEqual(TIER_TO_PICKAXE, { 1: 'wooden_pickaxe', 2: 'stone_pickaxe', 3: 'iron_pickaxe', 4: 'diamond_pickaxe', 5: 'netherite_pickaxe' });
  assert.deepEqual([PICKAXE_TIERS.golden_pickaxe, BLOCK_REQUIRED_TIER.iron_ore, BLOCK_REQUIRED_TIER.diamond_ore, BLOCK_REQUIRED_TIER.obsidian], [1, 2, 3, 4]);
  assert.ok(ARMOR_SLOT_RANK.head.netherite_helmet > ARMOR_SLOT_RANK.head.diamond_helmet && ARMOR_SLOT_RANK.head.turtle_helmet > ARMOR_SLOT_RANK.head.leather_helmet);
  assert.ok(WEAPON_RANK.netherite_sword > WEAPON_RANK.diamond_sword && WEAPON_RANK.trident > WEAPON_RANK.diamond_axe);

  for (const item of ['diamond_pickaxe', 'shield', 'water_bucket', 'red_bed', 'blue_shulker_box', 'splash_potion', 'writable_book']) assert.equal(isNonStackableItem(item), true);
  for (const item of ['cobblestone', 'diamond', 'bucket', 'ender_pearl', 'bread', 'written_book', 'compass', 'clock']) assert.equal(isNonStackableItem(item), false);
  assert.equal(isProtectedGearItem('diamond_pickaxe') && PROTECTED_GEAR_ITEMS.has('compass'), true);
  assert.equal(bodyFoodCatalog.ALWAYS_EDIBLE_FOODS, ALWAYS_EDIBLE_FOODS);
  assert.equal(bodyFoodCatalog.RISKY_FOODS, RISKY_FOODS);
  assert.ok(TWO_TALL_PLANTS.has('small_dripleaf') && isTwoTallPlantName('sunflower') && TWO_TALL_PLACEABLES.has('small_dripleaf') && TWO_TALL_PLACEABLES.has('armor_stand'));
  assert.equal(isHostileEntity({ name: 'bogged' }, null), false);
  assert.equal(isHostileEntity({ name: 'breeze' }, null), false);
  assert.equal(TAMEABLE_ENTITY_NAMES.has('wolf') && TAMEABLE_ENTITY_NAMES.has('camel'), true);
  for (const item of ['iron_pickaxe', 'cooked_beef', 'raw_iron', 'oak_log', 'water_bucket']) assert.equal(isHighValueDrop(item), true);
  for (const item of ['dirt', 'cobblestone', 'gravel', 'rotten_flesh']) assert.equal(isHighValueDrop(item), false);

  for (const [item, units] of [['coal', 8], ['blaze_rod', 12], ['coal_block', 80], ['lava_bucket', 100], ['oak_planks', 1.5], ['stripped_birch_log', 1.5], ['bamboo', 0.25], ['stone', 0]]) {
    assert.equal(fuelUnitsFor(item), units, item);
  }
  assert.equal(FUEL_ITEMS_PER_UNIT.scaffolding, 0.25);
  assert.deepEqual(SMELT_COMPATIBILITY, { ore: ['blast_furnace', 'furnace'], food: ['smoker', 'furnace'], general: ['furnace'] });
  assert.deepEqual([smeltCategoryFor('raw_iron'), smeltCategoryFor('cooked_beef'), smeltCategoryFor('sand')], ['ore', 'food', 'general']);
  assert.deepEqual(compatibleFurnacesFor('raw_iron'), ['blast_furnace', 'furnace']);
  assert.deepEqual(compatibleFurnacesFor('beef'), ['smoker', 'furnace']);
  assert.deepEqual(compatibleFurnacesFor('glass'), ['furnace']);
  assert.equal(ITEM_ZH_LABELS.diamond, '钻石');
  for (const [id, zh] of [['minecraft:diamond', '钻石'], ['netherite_pickaxe', '下界合金镐'], ['cherry_log', '樱花原木'], ['stripped_oak_log', '去皮橡木原木'], ['white_bed', '白色床'], ['iron_horse_armor', '铁马铠']]) {
    assert.equal(formatItemZh(id), zh);
  }

  // Safe foods
  assert.ok(Object.isFrozen(SAFE_FOODS_RANKED) && Object.isFrozen(KNOWN_SAFE_FOODS) && KNOWN_SAFE_FOODS instanceof Set);
  assert.equal(SAFE_FOODS_RANKED.length, 26);
  assert.equal(KNOWN_SAFE_FOODS.size, 26);
  assert.throws(() => KNOWN_SAFE_FOODS.add('rotten_flesh'), TypeError);
  assert.deepEqual(SAFE_FOODS_RANKED.slice(0, 2), ['cooked_beef', 'cooked_porkchop']);
  assert.ok(SAFE_FOODS_RANKED.indexOf('bread') < SAFE_FOODS_RANKED.indexOf('baked_potato'));
  assert.ok(SAFE_FOODS_RANKED.indexOf('golden_apple') < SAFE_FOODS_RANKED.indexOf('enchanted_golden_apple'));
  for (const okFood of ['apple', 'cooked_beef', ' minecraft:bread ', 'golden_carrot', 'sweet_berries']) assert.equal(isSafeFood(okFood), true);
  for (const badFood of ['rotten_flesh', 'spider_eye', 'pufferfish', 'chicken', 'beef', 'diamond_sword', '', null, '__proto__']) assert.equal(isSafeFood(badFood), false);

  // Single-source block match / harvest / display family / survival catalogs
  assert.ok([contracts.BLOCK_MATCH_GROUPS, contracts.HARVEST_PRODUCT_MAP, contracts.DISPLAY_FAMILY_MAP, PREFERRED_FUELS, CROP_CATALOG, SEED_TO_CROP].every(Object.isFrozen));
  assert.throws(() => BULK_JUNK_ITEMS.add('diamond'), TypeError);
  assert.ok(BULK_JUNK_ITEMS.has('cobblestone') && BULK_JUNK_ITEMS.has('rotten_flesh'));
  assert.deepEqual([isFuelItem('coal'), isFuelItem('oak_planks'), isFuelItem('cobblestone')], [true, true, false]);
  assert.deepEqual([LIVING_CROP_MATURE_AGE.wheat, LIVING_CROP_MATURE_AGE.beetroots, CROP_HARVEST_SOURCES.carrot], [7, 3, 'carrots']);
  assert.deepEqual(CROP_HARVEST_RESULTS.beetroots, ['beetroot', 'beetroot_seeds']);
  assert.equal(PLAYBOOK_MODULES.transfer != null, true);
  assert.equal(globalThis.__SURVIVAL_CATALOGS.BULK_JUNK_ITEMS, BULK_JUNK_ITEMS);
  assert.equal(globalThis.__SURVIVAL_CATALOGS.CROP_CATALOG, CROP_CATALOG);

  for (const [q, expected] of [
    ['minecraft:iron', ['iron_ore', 'deepslate_iron_ore']], ['gold', ['gold_ore', 'deepslate_gold_ore', 'nether_gold_ore']],
    ['diamond', ['diamond_ore', 'deepslate_diamond_ore']], ['lapis_lazuli', ['lapis_ore', 'deepslate_lapis_ore']],
    ['cobblestone', ['stone', 'cobblestone']], ['oak_log', ['oak_log', 'stripped_oak_log']],
    ['wood', ['#logs']], ['ores', ['#ores']], ['beds', ['#beds']], ['flint', ['gravel']], ['__proto__', []],
  ]) {
    assert.deepEqual(contracts.resolveBlockMatchNames(q), expected, q);
  }
  assert.deepEqual(contracts.resolveHarvestProducts('iron_ore'), ['raw_iron', 'iron_ore', 'deepslate_iron_ore']);
  assert.deepEqual(contracts.resolveHarvestProducts('nether_gold_ore'), ['gold_nugget', 'nether_gold_ore']);
  assert.deepEqual(contracts.resolveHarvestProducts(['minecraft:stone', 'coal_ore']), ['cobblestone', 'stone', 'coal', 'coal_ore', 'deepslate_coal_ore']);
  assert.equal(contracts.resolveHarvestProducts('iron_ore').includes('iron_ingot'), false);
  assert.deepEqual([contracts.isLogItemName('minecraft:stripped_cherry_log'), contracts.isLogItemName('bamboo_block'), contracts.isLogItemName('oak_planks')], [true, true, false]);
  assert.deepEqual([contracts.isOreItemName('raw_iron'), contracts.isOreItemName('ancient_debris'), contracts.isOreItemName('iron_ingot')], [true, true, false]);

  // Block classes & item NLP & geometry
  assert.equal(normalizeBlockName('minecraft:water'), 'water');
  assert.equal(normalizeBlockName(null), '');
  assert.deepEqual([
    isAirBlockName('cave_air'), isWaterBlockName('seagrass'), isLavaBlockName('flowing_lava'), isFireBlockName('soul_fire'),
    isFluidBlockName('water'), isBrokenReplacementBlockName('air'), isUnbreakableBlockName('bedrock'),
    isFallingBlockName('red_concrete_powder'), isFallingBlockName('stone'),
    isWaterloggedState({ properties: { waterlogged: 'true' } }), isWaterBlock({ name: 'oak_slab', properties: { waterlogged: true } }), isWaterBlock(null),
  ], [true, true, true, true, true, true, true, true, false, true, true, false]);

  assert.deepEqual(MINERAL_CATEGORY_ITEMS.diamond, ['diamond', 'diamond_ore', 'deepslate_diamond_ore', 'diamond_block']);
  for (const [q, item, ok] of [
    ['包里有钻石吗', 'diamond_ore', true], ['包里有钻石吗', 'diamond_pickaxe', false],
    ['铁矿', 'raw_iron', true], ['gold', 'golden_apple', false], ['coal', 'charcoal', false], ['红石', 'redstone', true],
  ]) {
    assert.equal(matchResourceCategory(q, item), ok, `${q}:${item}`);
  }
  for (const [q, label] of [
    ['包里有绿宝石吗', '绿宝石'], ['lapis_lazuli', '青金石'], ['钻石', '钻石'], ['红石粉', '红石'],
    ['木炭够不够', '木炭'], ['煤炭还有吗', '煤炭'], ['铁矿', '铁矿/铁'], ['金锭', '金矿/金'],
    ['铜矿', '铜矿/铜'], ['圆石', '石料'], ['oak logs', '木材'], ['火把', '火把'],
    ['包里有钻石镐吗', null], ['金苹果', null], ['', null],
  ]) {
    assert.equal(matchResourceCategoryLabel(q), label, q);
  }

  assert.equal(isValidPoint({ x: 1.5, y: 64, z: -0.5 }), true);
  for (const bad of [null, [], {}, { x: 1, y: 64 }, { x: NaN, y: 64, z: 0 }, { x: 1, y: Infinity, z: 0 }]) {
    assert.deepEqual([isValidPoint(bad), toCellKey(bad), toRegionKey('overworld', bad)], [false, null, null]);
  }
  assert.deepEqual([toCellKey({ x: 1.9, y: 64, z: -0.1 }), toCellKey({ x: -0, y: 0, z: 0 })], ['1,64,-1', '0,0,0']);
  assert.deepEqual(
    [toRegionKey('overworld', { x: 4, y: 64, z: -1 }), toRegionKey('the_nether', { x: -4, y: 31, z: -5 }), toRegionKey({ x: 4, y: 64, z: -1 }), toRegionKey('overworld')],
    ['overworld|1,16,-1', 'the_nether|-1,7,-2', '1,16,-1', null]
  );

  // Survival rules & 20 seed knowledge cards
  assert.equal(SURVIVAL_RULES_1201.REGEN_MIN_FOOD, 18);
  assert.equal(resolveOreYBand('deepslate_diamond_ore')?.bestY, -59);
  assert.equal(resolveOreYBand('unknown_block'), null);
  assert.equal(isOreYDeviated('diamond', 12, 'overworld')?.deviated, true);
  assert.equal(isOreYDeviated('diamond', -58, 'overworld')?.deviated, false);
  assert.equal(isOreYDeviated('ancient_debris', 15, 'overworld')?.wrongDimension, true);
  assert.equal(isOreYDeviated('diamond', NaN, 'overworld'), null);
  const policyObj = buildRuntimeSurvivalPolicy();
  assert.equal(policyObj.regenMinFood, 18);
  assert.equal(policyObj.oreBestY.diamond, -59);
});

test('Policy layer enforces CommandPolicy, BlockWritePolicy, OwnerRegistry, entity-policy, and owner-stop guards', async () => {
  // CommandPolicy
  let now = 1000;
  const cmd = new CommandPolicy({ cheatShortcuts: false, sayMinIntervalMs: 500, clock: () => now });
  assert.equal(cmd.cheatShortcuts, false);
  assert.equal(cmd.validatePlainChat('  你好呀  '), '你好呀');
  assert.throws(() => cmd.validatePlainChat('too fast'), (e) => e.code === ERROR_CODES.LIMIT_EXCEEDED && e.retryable === true);
  assert.equal(cmd.validatePlainChat('no-rate', { recordRateLimit: false }), 'no-rate');
  now += 600;
  for (const bad of ['/tp @s 0 64 0', 'a\nb', 'a\rb', '\thi', 'hi\0', 'bad\x7f', '§cAdmin']) {
    assert.throws(() => cmd.validatePlainChat(bad), { code: ERROR_CODES.POLICY_DENIED });
  }
  for (const bad of [123, '   ', 'a'.repeat(201)]) assert.throws(() => cmd.validatePlainChat(bad), { code: ERROR_CODES.BAD_ARGUMENT });

  // dispatchPlainChat rolls back rate limit on sync throw / async rejection
  assert.throws(() => cmd.dispatchPlainChat('fail sync', () => { throw new Error('net'); }), /net/);
  await assert.rejects(() => cmd.dispatchPlainChat('fail async', () => Promise.reject(new Error('net2'))), /net2/);
  assert.equal(cmd.dispatchPlainChat('succeeds immediately', (line) => line), 'succeeds immediately');

  // BlockWritePolicy
  const openBw = new BlockWritePolicy({ requireAuthorizedZones: false });
  assert.equal(openBw.checkWrite({ action: 'dig', worldProfile: 'local', dimension: 'overworld', pos: { x: 1, y: 64, z: 1 } }).allowed, true);
  openBw.addAuthorizedZone({ id: 'place-only', worldProfile: 'local', dimension: 'overworld', min: { x: 0, y: 64, z: 0 }, max: { x: 10, y: 70, z: 10 }, allowDig: false, allowPlace: true });
  openBw.addAuthorizedZone({ id: 'dig-only', worldProfile: 'local', dimension: 'overworld', min: { x: 2, y: 64, z: 2 }, max: { x: 5, y: 68, z: 5 }, allowDig: true, allowPlace: false });
  openBw.addProtectedRegion({ id: 'house', worldProfile: 'local', dimension: 'overworld', min: { x: 0, y: 64, z: 0 }, max: { x: 1, y: 68, z: 1 } });
  assert.equal(openBw.checkWrite({ action: 'place', worldProfile: 'local', dimension: 'overworld', pos: { x: 1, y: 65, z: 1 } }).code, ERROR_CODES.PROTECTED_REGION);
  assert.equal(openBw.checkWrite({ action: 'place', worldProfile: 'local', dimension: 'overworld', pos: { x: 6, y: 65, z: 6 }, isTargetEmpty: false }).code, ERROR_CODES.POLICY_DENIED);
  assert.equal(openBw.checkWrite({ action: 'dig', worldProfile: 'local', dimension: 'overworld', pos: { x: 3, y: 65, z: 3 } }).allowed, true);
  assert.equal(openBw.checkWrite({ action: 'replace', worldProfile: 'local', dimension: 'overworld', pos: { x: 3, y: 65, z: 3 } }).code, ERROR_CODES.POLICY_DENIED);
  assert.equal(openBw.checkWrite({ action: 'dig', worldProfile: 'local', dimension: 'the_nether', pos: { x: 99, y: 64, z: 99 } }).allowed, true);
  assert.equal(openBw.checkUse({ worldProfile: 'local', dimension: 'overworld', pos: { x: 2, y: 65, z: 1 }, bufferRadius: 1 }).code, ERROR_CODES.PROTECTED_REGION);
  assert.throws(() => openBw.assertUse({ worldProfile: 'local', dimension: 'overworld', pos: { x: 0, y: 65, z: 0 } }), { code: ERROR_CODES.PROTECTED_REGION });
  assert.equal(openBw.checkUse({ worldProfile: 'local', dimension: 'overworld', pos: { x: 8, y: 65, z: 8 } }).allowed, true);

  const strictBw = new BlockWritePolicy({ requireAuthorizedZones: true });
  const navQ = { worldProfile: 'local', dimension: 'overworld', pos: { x: -1, y: 64, z: 0 } };
  assert.throws(() => strictBw.isProtected({ ...navQ, pos: { x: -0.2, y: 64, z: 0 } }), { code: ERROR_CODES.BAD_ARGUMENT });
  assert.equal(strictBw.canEditForNavigation({ ...navQ, action: 'place' }).code, ERROR_CODES.POLICY_DENIED);
  strictBw.addAuthorizedZone({ ...navQ, id: 'pad', min: navQ.pos, max: navQ.pos, allowPlace: true, allowDig: false });
  assert.deepEqual(strictBw.canEditForNavigation({ ...navQ, action: 'place' }), { allowed: true });
  assert.equal(strictBw.canEditForNavigation({ ...navQ, action: 'dig' }).code, ERROR_CODES.POLICY_DENIED);
  strictBw.addProtectedRegion({ ...navQ, id: 'pad', min: navQ.pos, max: navQ.pos });
  assert.deepEqual([strictBw.isProtected(navQ), strictBw.isProtected({ ...navQ, worldProfile: 'other' })], [true, false]);
  assert.equal(strictBw.canEditForNavigation({ ...navQ, action: 'place' }).code, ERROR_CODES.PROTECTED_REGION);
  for (const badBox of [
    { id: 'nan', worldProfile: 'w', dimension: 'overworld', min: { x: NaN, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } },
    { id: 'flt', worldProfile: 'w', dimension: 'overworld', min: { x: 0.5, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } },
    { id: 'flg', worldProfile: 'w', dimension: 'overworld', min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 }, allowDig: 'yes' },
  ]) {
    assert.throws(() => strictBw.addAuthorizedZone(badBox), { code: ERROR_CODES.BAD_ARGUMENT });
  }

  // OwnerRegistry
  const offlineReg = new OwnerRegistry({ owners: [{ name: 'Steve', uuid: '550E8400-E29B-41D4-A716-446655440000' }], friends: ['Bob'], authMode: 'offline' });
  assert.equal(offlineReg.listOwners()[0].uuid, '550e8400e29b41d4a716446655440000');
  assert.equal(offlineReg.listFriends().length, 1);
  assert.deepEqual([offlineReg.getRole({ name: 'steve' }), offlineReg.getRole({ name: 'bob' }), offlineReg.getRole({ name: 'stranger' })], ['owner', 'friend', 'stranger']);
  assert.equal(offlineReg.isFriend({ name: 'bob' }), true);
  const msReg = new OwnerRegistry({ owners: [{ name: 'Steve', uuid: '550e8400-e29b-41d4-a716-446655440000' }, 'Alex'], authMode: 'microsoft' });
  assert.deepEqual([msReg.isOwner({ uuid: '550e8400-e29b-41d4-a716-446655440000' }), msReg.isOwner({ name: 'Steve' }), msReg.isOwner({ name: 'alex' })], [true, false, true]);
  for (const badEntry of ['', null, {}]) assert.throws(() => offlineReg.bindOwner(badEntry), { code: ERROR_CODES.BAD_ARGUMENT });

  // entity-policy
  const neutralMobs = ['zombified_piglin', 'enderman', 'piglin', 'iron_golem', 'wolf', 'bee', 'polar_bear', 'panda', 'llama', 'trader_llama', 'dolphin', 'goat'];
  const defs = { enderman: { name: 'enderman', type: 'hostile' }, zombie: { name: 'zombie', type: 'hostile' } };
  for (const name of neutralMobs) {
    assert.equal(isHostileEntity({ name, type: 'hostile', kind: 'Hostile mobs' }), false);
    assert.equal(isHostileEntity({ name, type: 'hostile' }, defs), false);
    assert.equal(isHostileEntity({ name, hostile: true }), true);
  }
  assert.deepEqual([isHostileEntity({ name: 'zombie' }, defs), isHostileEntity({ name: 'zombie' }), isHostileEntity({ type: 'player', hostile: true })], [true, true, false]);
  assert.deepEqual([isPlayerEntity({ type: 'player' }), isNonCombatEntity({ name: 'boat' }), isNonCombatEntity({ type: 'projectile' })], [true, true, true]);
  assert.equal(assertLegalCombatTarget({ name: 'zombie', type: 'mob' }).name, 'zombie');
  for (const badTarget of [null, { isValid: false, name: 'zombie' }, {}, { type: 'player', name: 'Steve' }, { name: 'item', type: 'object' }]) {
    assert.throws(() => assertLegalCombatTarget(badTarget), { code: ERROR_CODES.POLICY_DENIED });
  }

  const attackerPos = { x: 0, y: 64, z: 0 };
  const targetPos = { x: 2.5, y: 64, z: 0 };
  assert.deepEqual(canSweepSafely({ attackerPos, targetPos, entities: [{ id: 9, type: 'player', pos: { x: 1.8, y: 64, z: 1.8 } }] }), { safe: false, nearbyPlayerIds: [9] });
  const widePlayer = { id: 10, type: 'player', pos: { x: 1.5, y: 64, z: 2.3 } };
  assert.equal(canSweepSafely({ attackerPos, targetPos, entities: [widePlayer] }).safe, true);
  assert.deepEqual(canSweepSafely({ attackerPos, targetPos, target: { width: 2.0, height: 2.2 }, entities: [widePlayer] }), { safe: false, nearbyPlayerIds: [10] });
  assert.equal(canSweepSafely({ attackerPos, targetPos, entities: [{ id: 11, type: 'player', pos: { x: 2.5, y: 64, z: 1.8 } }] }).safe, true);
  assert.equal(canSweepSafely({ attackerPos, targetPos, attackerId: 1, entities: new Map([[1, { id: 1, type: 'player', pos: { x: 1, y: 64, z: 0 } }]]) }).safe, true);

  // owner-stop
  for (const stopMsg of ['先停一下，等雨停再过来', '停一下，别挖了', '先停一下！等雨停再过来', '先停一下\n等雨停再过来', 'stop, wait at the bus stop']) {
    assert.equal(isOwnerStopPhrase(stopMsg), true, stopMsg);
  }
  for (const nonStop of ['等雨停再过来', '等雨停再走', '别停，继续挖', '不要停下来', '刚才为什么停了', '等一下再停', '别停下', '别停\n继续挖']) {
    assert.equal(isOwnerStopPhrase(nonStop), false, nonStop);
  }
});
