import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONTRACTS_DIST = resolve(ROOT, 'dist/contracts/index.js');
if (!existsSync(CONTRACTS_DIST)) {
  throw new Error(`Missing build output (${CONTRACTS_DIST}). 请先运行 npm run build`);
}
const {
  API_VERSION,
  PROTOCOL_VERSION,
  LIMITS,
  MCP_TOOLS,
  SCRIPT_CAPABILITIES,
  PLAYBOOK_CATALOG,
  ERROR_CODES,
} = await import(pathToFileURL(CONTRACTS_DIST).href);
const DIRECTORY = resolve(ROOT, 'plugin/skills/play-minecraft/references');
const notice = '<!-- AUTO-GENERATED FROM src/contracts/. DO NOT EDIT BY HAND. Run `npm run gen:api`. -->';
const domains = [
  ['sense', 'Observe state, blocks, entities, drops, recipes, and chat', /^(observe|find|wait|say)$/, 'mc.observe({what:"state"})'],
  ['move', 'Camera aim, keyboard controls, and movement', /^(look|control|move)$/, 'mc.move({to:{x:4,y:64,z:2},route:"safe"})'],
  ['act', 'Right-click use, block digging, and melee/ranged attack', /^(use|dig|attack)$/, 'mc.use({via:"held",held:"water_bucket"})'],
  ['items', 'Equipment, window slots/crafting, and item drops', /^(equip|window|drop)$/, 'mc.window({action:"craft",item:"oak_planks",count:2})'],
];
export const API_DOC_FILES = Object.freeze(['playbooks-index.md', 'api-index.md', ...domains.map(([name]) => name + '.md'), 'api.md']);

function overview(title) {
  const lines = [
    notice,
    '',
    title,
    '',
    `- Protocol version: \`${PROTOCOL_VERSION}\``,
    `- Script API version: \`${API_VERSION}\``,
    `- Limits: max \`${LIMITS.RUN_SCRIPT_MAX_API_CALLS}\` API calls/script, \`${LIMITS.RUN_SCRIPT_WALL_MS / 60_000}\` min wall clock, \`${LIMITS.RUN_SCRIPT_SYNC_WAIT_MS / 1_000}\` s sync return window, \`${LIMITS.SCRIPT_MAX_SAY_CALLS}\` \`mc.say\`/script, \`${LIMITS.PLACEMENT_CONFIRM_TIMEOUT_MS}\` ms server block confirm.`,
    '',
    '## MCP Tools',
    '',
    '| Tool | Read-only | Purpose |',
    '| :--- | :---: | :--- |',
  ];

  for (const tool of MCP_TOOLS) {
    lines.push(`| \`${tool.name}\` | ${tool.readOnly ? 'yes' : 'no'} | ${tool.description} |`);
  }

  return lines;
}

function capabilities(caps) {
  const lines = [];
  lines.push('Read capabilities may run concurrently with `Promise.all(...)`. Write capabilities acquire the single body write slot serially.');
  lines.push('');

  for (const cap of caps) {
    lines.push(`### \`${cap.id}\` (${cap.kind})`);
    lines.push('');
    lines.push('```ts');
    lines.push(cap.signature);
    lines.push('```');
    lines.push('');
    lines.push(cap.summary);
    if (cap.params.length > 0) {
      lines.push('');
      for (const p of cap.params) {
        const req = p.required ? 'required' : `optional, default=${JSON.stringify(p.default)}`;
        lines.push(`- \`${p.name}\` (\`${p.type}\`, ${req}): ${p.description}`);
      }
    }
    lines.push(`- Returns: \`${cap.returns}\``);
    lines.push('');
  }

  return lines;
}

function formatCompactParams(params) {
  if (!params.length) return '—';
  return params
    .map((p) => (p.required ? `\`${p.name}*\`` : p.default !== undefined ? `\`${p.name}=${JSON.stringify(p.default)}\`` : `\`${p.name}\``))
    .join(', ');
}

function inlineSchemasSection() {
  return [
    '## Inline Nested Schemas',
    '',
    '- **Receipt**: `{ status: "ok"|"blocked"|"partial"|"unconfirmed"|"unknown", effects: "confirmed"|"partial"|"unknown", dispatch?: "notSent"|"sent"|"inDoubt", reason? }`. Use `lib.helpers.classifyReceipt(receipt)`; retry safe unsent writes, reconcile unknown effects before continuing.',
    '- **Coords**: `Pos` = `{ x, y, z }` (int); `Point` = `{ x, y, z }` (float).',
    '- **`Snapshot` (`observe({ what: "state" })`)**: `{ epoch, dimension, ultrawarm, levelId?, pos, yaw, pitch, health, food, onGround, oxygen?, isInWater?, inWater?, breathState?, activeReflex?, isInLava?, env: { dayPhase, weather, biome, light }, time: { timeOfDay, isDay }, inventory, emptySlots, equipment: { hand, offhand, head, torso, legs, feet }, potionEffects, effects, hotbar, nearby: [{ id, name, type, distance, pos, related? }], loadedChunkRadius, activeJob }`.',
    '- **`BlocksResult` (`observe({ what: "blocks", positions, includeProps? })`)**: `{ epoch, dimension, blocks: [{ pos, state: "known"|"unloaded"|"uncertain", block?, properties? }] }` (`1..128` cells <=48m).',
    '- **`BoxResult` (`observe({ what: "box", min, max, includeProps? })`)**: `{ min, max, size, palette, rle, complete }` (3D RLE, `1..4096` cells).',
    '- **`ScanAroundResult` (`observe({ what: "scan", radius? })`)**: `{ center, dimension, yaw, sampledAt, radius, grid: string[], legend }` (`radius` `4..24`; `@` self `.` level `^` up `,` down `v` drop `#` wall `~` water `!` lava `x` buffer `T` tree `?` unloaded).',
    '- **`WindowSnapshot` (`observe({ what: "window" })`)**: `{ epoch, windowGeneration, isPlayerInventory, id, type, title, slotCount, inventoryStart, inventoryStateStale, properties, containerSlots, playerSlots, craftingSlots, armorSlots, cursor }`. Use a player stack\'s `windowSlot` for window actions; verify transfers with `changedSlots`.',
    '- **`FindResult` (`find({ kind, ... })`)** (`radius` `1..96`, `limit` `1..128`): `blocks` (`name`/`names`, `#ores|#logs|#fluids|#stations|#beds`, `props`, `cluster`, `exposedOnly: true|"open_face"`) -> `[{ block, pos: { x, y, z }, distance }]` (or cluster `{ center, samplePos, count, minY, maxY, distance, block }`); `entities` (`category`, `username`) -> `[{ id, name, username?, type, category?, pos, distance, health? }]`; `drops` -> `[{ id, item, count, pos, distance? }]`; `recipes` -> `{ recipes: [{ item, yield, requiresTable, ingredients }] }`.',
    '- **`mc.use` `aim` / `want`**: `aim` (`pos`, `normal?`, `cursor?`, `fluidSource?`, `point?`, `entityId?`, `localPoint?`); `want` (`block`, `props`, `portalFrame`, `window`, `targetProps`); held eat/bow/shield uses `via: "held", gesture: "hold"|"release"|"cancel"|"fire", holdMs` (`fire` shoots bow/crossbow with ballistic lead).',
  ];
}

function canonicalExamplesSection() {
  return [
    '## Canonical JS Examples',
    '',
    '```js',
    '// 1. Ignite a Nether portal frame',
    'await mc.use({ via: "block", held: "flint_and_steel", aim: { pos: baseObsidian, normal: { x: 0, y: 1, z: 0 } }, want: { portalFrame } });',
    '// 2. Pour water or scoop a fluid source',
    'await mc.use({ via: "held", held: "water_bucket", aim: { pos: pourCell } });',
    'await mc.use({ via: "held", held: "bucket", aim: { fluidSource: sourcePos } });',
    '// 3. Open furnace and move ore into input slot 0',
    'const opened = await mc.use({ via: "block", aim: { pos: furnacePos }, want: { window: true } });',
    'const win = await mc.observe({ what: "window" });',
    'const ore = win.playerSlots.find(slot => slot.name === "raw_iron");',
    'if (ore && !win.isPlayerInventory && win.id === opened.window?.id) {',
    '  await mc.window({ action: "move", from: ore.windowSlot, to: 0, count: Math.min(8, ore.count), windowId: win.id, generation: win.windowGeneration });',
    '}',
    '// 4. Search clustered ore veins across loaded chunks',
    'const veins = await mc.find({ kind: "blocks", names: ["#ores"], radius: 48, cluster: true });',
    '// 5. Read a 3D RLE volume (<= 4096 cells)',
    'const box = await mc.observe({ what: "box", min: { x: 0, y: 63, z: 0 }, max: { x: 7, y: 68, z: 7 } });',
    '// 6. Narrate live progress inside a multi-minute script (max 5/script, no "/")',
    'await mc.say({ text: "发现铁矿脉，正在顺着矿道往下挖。" });',
    '```',
  ];
}

function errors(lines) {
  lines.push('## Error Codes', '');
  lines.push(Object.keys(ERROR_CODES).map((k) => `\`${k}\``).join(', '));
  lines.push('');

  return lines.join('\n');
}

export function renderApiDocs() {
  return errors([
    ...overview('# GeminiOVO Script & MCP API Reference'),
    '',
    '## Whitelisted `mc.*` Script Capabilities',
    '',
    ...capabilities(SCRIPT_CAPABILITIES),
  ]);
}

export function renderApiDocFiles() {
  const files = {}, seen = new Set(), tableRows = [];
  let coreCount = 0;
  const collectCaps = (match) => {
    const caps = SCRIPT_CAPABILITIES.filter((c) => match.test(c.id.slice(3)));
    for (const { id } of caps) {
      if (seen.has(id)) throw new Error('Duplicate capability: ' + id);
      seen.add(id);
    }
    return caps;
  };
  for (const [name, purpose, match, example] of domains) {
    const caps = collectCaps(match);
    coreCount += caps.length;
    files[name + '.md'] = [notice, '', '# ' + purpose, '', ...capabilities(caps)].join('\n');
    tableRows.push(`| [${purpose}](${name}.md) | ${caps.map((c) => '`' + c.id + '`').join(', ')} | \`${example}\` |`);
  }
  if (seen.size !== SCRIPT_CAPABILITIES.length || SCRIPT_CAPABILITIES.some((c) => !seen.has(c.id))) {
    throw new Error('API doc domains must cover every SCRIPT_CAPABILITIES entry once.');
  }

  const compactCaps = SCRIPT_CAPABILITIES.flatMap((cap) => [
    `### \`${cap.id}\` (${cap.kind})`,
    `\`${cap.signature}\` — ${cap.summary} Returns \`${cap.returns}\`.`,
    '',
  ]);

  const index = [
    notice,
    '',
    '# Minecraft companion API index',
    '',
    `Protocol \`${PROTOCOL_VERSION}\`, Script API \`${API_VERSION}\`: max \`${LIMITS.RUN_SCRIPT_MAX_API_CALLS}\` calls/script, \`${LIMITS.RUN_SCRIPT_WALL_MS / 60_000}\` min wall, \`${LIMITS.RUN_SCRIPT_SYNC_WAIT_MS / 1_000}\` s sync window (\`get_events\` continues), max \`${LIMITS.SCRIPT_MAX_SAY_CALLS}\` \`mc.say\`/script.`,
    '',
    '## All 13 `mc.*` Primitives',
    '',
    ...compactCaps,
    ...inlineSchemasSection(),
    '',
    ...canonicalExamplesSection(),
    '',
    '## Domain References',
    '',
    `| Domain | Capabilities (${coreCount}) | Example |`,
    '| --- | --- | --- |',
    ...tableRows,
    '',
    `[Full API reference (${SCRIPT_CAPABILITIES.length})](api.md)`,
  ];
  index.push('', '## MCP Tools', '', '| Tool | Read-only | Purpose |', '| :--- | :---: | :--- |');
  for (const tool of MCP_TOOLS) {
    index.push(`| \`${tool.name}\` | ${tool.readOnly ? 'yes' : 'no'} | ${tool.description} |`);
  }
  files['playbooks-index.md'] = renderPlaybooksIndex();
  files['api-index.md'] = errors([...index, '']);
  files['api.md'] = renderApiDocs();
  return files;
}

function formatPlaybookParams(spec) {
  const entries = Object.entries(spec.paramsSchema);
  if (!entries.length) return '—';
  const tags = entries.map(([name, meta]) => {
    const req = meta.required ? '*' : '';
    const def = meta.default !== undefined ? `=${JSON.stringify(meta.default)}` : '';
    return `\`${name}${req}${def}\``;
  });
  return tags.join(', ');
}

function renderPlaybooksIndex() {
  const rows = PLAYBOOK_CATALOG.map(
    (spec) => `| \`${spec.id}\` | ${formatPlaybookParams(spec)} | ${spec.summary} |`
  );
  const examples = [
    PLAYBOOK_CATALOG.find((p) => p.id === 'gather')?.example,
    PLAYBOOK_CATALOG.find((p) => p.id === 'produce')?.example,
  ].filter(Boolean);

  return [
    notice,
    '',
    '# GeminiOVO Playbooks Index',
    '',
    'Submit `run_script({ playbook, params, request_id })` or one `pipeline: { op: "start", steps }` (`version=1`, `$ref`).',
    '',
    `- \`${LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_WRITE_CALLS}\` writes + \`${LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_READ_CALLS}\` reads / ${LIMITS.RUN_SCRIPT_WALL_MS / 60_000} min, ${LIMITS.RUN_SCRIPT_SYNC_WAIT_MS / 1_000}s first window; then \`get_events\`. Max ${LIMITS.SCRIPT_MAX_SAY_CALLS} chat lines/job; custom JS: ${LIMITS.RUN_SCRIPT_MAX_API_CALLS} calls.`,
    '',
    '## 8 Reusable Playbooks (`*` required)',
    '',
    '| Playbook | Params & Defaults | Purpose |',
    '| --- | --- | --- |',
    ...rows,
    '',
    '> `retreat_home` uses a known home; `surface` needs no point. For drops: travel, `survey(drops)`, then `gather` with `recoverDrops` and exact item names (default count 1, radius 12). Set `inspect: true` for live container contents.',
    '',
    '## Examples',
    '',
    '```json',
    ...examples.map((ex, i) => JSON.stringify({ ...ex, request_id: `pb-${i + 1}` })),
    '```',
    '',
    'Reconcile unknown effects before more writes. Read [api-index.md](api-index.md) only for custom JS or local playbook overrides.',
    '',
  ].join('\n');
}

const isMain = resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url);
if (isMain) {
  const checkOnly = process.argv.includes('--check');
  const expected = renderApiDocFiles();
  if (!checkOnly) mkdirSync(DIRECTORY, { recursive: true });
  for (const name of API_DOC_FILES) {
    const path = resolve(DIRECTORY, name);
    if (checkOnly) {
      let actual;
      try { actual = readFileSync(path, 'utf8').replace(/\r\n/g, '\n'); } catch { /* missing */ }
      if (actual !== expected[name]) {
        console.error('[gen-api-docs] Missing or drifted: ' + name + '; run npm run gen:api.');
        process.exitCode = 1;
      }
    } else writeFileSync(path, expected[name], 'utf8');
  }
  if (!process.exitCode) console.log('[gen-api-docs] ' + (checkOnly ? 'Verified' : 'Generated') + ' ' + API_DOC_FILES.length + ' API references.');
}
