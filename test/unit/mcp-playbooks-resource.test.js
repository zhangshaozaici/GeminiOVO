import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  API_VERSION,
  LIMITS,
  MCP_TOOL_NAMES,
  PLAYBOOK_CATALOG,
  PLAYBOOK_IDS,
  PROTOCOL_VERSION,
} from '../../dist/contracts/index.js';
import { StdioMcpBridge } from '../../dist/bridge/index.js';

const cliPath = fileURLToPath(new URL('../../dist/bridge/cli.js', import.meta.url));

function createOfflineBridgeRig(t) {
  let receive;
  let id = 0;
  const sent = [];
  const bridge = new StdioMcpBridge({ diagnostics: null }).start({
    listen: (fn) => {
      receive = fn;
    },
    send: (line) => {
      sent.push(JSON.parse(line));
    },
    onClose: () => {},
    close: () => {},
  });
  t.after(() => bridge.close());

  const rpc = async (method, params = {}) => {
    const reqId = ++id;
    await receive(JSON.stringify({ jsonrpc: '2.0', id: reqId, method, params }));
    return sent.find((m) => m.id === reqId);
  };
  const init = async () => {
    const res = await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'playbook-resource-test', version: '1.0.0' },
    });
    await receive(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    return res;
  };
  return { rpc, init };
}

test('on-demand playbook summary and detail resources derive from PLAYBOOK_CATALOG with exact parity and zero client calls', async (t) => {
  const rig = createOfflineBridgeRig(t);
  await rig.init();

  // Existing 9 permanent tools remain unchanged.
  const toolsRes = await rig.rpc('tools/list');
  assert.deepEqual(
    toolsRes.result.tools.map((tool) => tool.name),
    MCP_TOOL_NAMES,
  );
  assert.equal(toolsRes.result.tools.length, 9);

  // Discovery via resources/list and resources/templates/list exposes full, summary, and all 8 details.
  const listRes = await rig.rpc('resources/list');
  const listedUris = listRes.result.resources.map((r) => r.uri);
  assert.ok(listedUris.includes('gemini-ovo://playbooks'));
  assert.ok(listedUris.includes('gemini-ovo://playbooks/summary'));
  for (const id of PLAYBOOK_IDS) {
    assert.ok(listedUris.includes(`gemini-ovo://playbooks/${id}`), `missing ${id} in resources/list`);
  }

  const tplRes = await rig.rpc('resources/templates/list');
  assert.ok(
    tplRes.result.resourceTemplates.some((tpl) => tpl.uriTemplate === 'gemini-ovo://playbooks/{id}'),
    'resources/templates/list should advertise gemini-ovo://playbooks/{id}',
  );

  // Full catalog stays 100% backward compatible.
  const fullRead = await rig.rpc('resources/read', { uri: 'gemini-ovo://playbooks' });
  assert.equal(fullRead.error, undefined);
  const fullText = fullRead.result.contents[0].text;
  const full = JSON.parse(fullText);
  assert.equal(full.api_version, API_VERSION);
  assert.equal(full.protocol_version, PROTOCOL_VERSION);
  assert.deepEqual(full.limits, {
    max_write_calls: LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_WRITE_CALLS,
    max_read_calls: LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_READ_CALLS,
    wall_ms: LIMITS.RUN_SCRIPT_WALL_MS,
  });
  assert.deepEqual(full.playbooks, PLAYBOOK_CATALOG);

  // Compact summary lists all 8 playbooks with direct detail URIs and matches shared version/limits.
  const summaryRead = await rig.rpc('resources/read', { uri: 'gemini-ovo://playbooks/summary' });
  assert.equal(summaryRead.error, undefined);
  assert.equal(summaryRead.result.contents[0].uri, 'gemini-ovo://playbooks/summary');
  assert.equal(summaryRead.result.contents[0].mimeType, 'application/json');
  const summaryText = summaryRead.result.contents[0].text;
  const summary = JSON.parse(summaryText);
  assert.equal(summary.api_version, full.api_version);
  assert.equal(summary.protocol_version, full.protocol_version);
  assert.deepEqual(summary.limits, full.limits);
  assert.equal(summary.detail_uri_template, 'gemini-ovo://playbooks/{id}');
  assert.equal(summary.full_catalog_uri, 'gemini-ovo://playbooks');
  assert.equal(summary.playbooks.length, PLAYBOOK_IDS.length);
  assert.ok(
    Buffer.byteLength(summaryText, 'utf8') < Buffer.byteLength(fullText, 'utf8') / 10,
    'summary payload should be dramatically smaller than full catalog',
  );

  const fullById = new Map(full.playbooks.map((pb) => [pb.id, pb]));
  for (const entry of summary.playbooks) {
    const expected = fullById.get(entry.id);
    assert.ok(expected, `unknown id in summary: ${entry.id}`);
    assert.deepEqual(entry, {
      id: expected.id,
      version: expected.version,
      stage: expected.stage,
      summary: expected.summary,
      uri: `gemini-ovo://playbooks/${expected.id}`,
    });

    // Follow summary URI to read single playbook detail and verify exact contract parity.
    const detailRead = await rig.rpc('resources/read', { uri: entry.uri });
    assert.equal(detailRead.error, undefined, `failed reading ${entry.uri}`);
    assert.equal(detailRead.result.contents[0].uri, entry.uri);
    assert.equal(detailRead.result.contents[0].mimeType, 'application/json');
    const detail = JSON.parse(detailRead.result.contents[0].text);
    assert.equal(detail.api_version, full.api_version);
    assert.equal(detail.protocol_version, full.protocol_version);
    assert.deepEqual(detail.limits, full.limits);
    assert.deepEqual(detail.playbook, expected);
  }
});

test('resources/read rejects unknown playbook IDs, path traversal, prototype keys, and malformed URIs', async (t) => {
  const rig = createOfflineBridgeRig(t);
  await rig.init();

  const invalidParams = [
    {},
    { uri: null },
    { uri: 123 },
    { uri: '' },
    { uri: 'gemini-ovo://playbooks/' },
    { uri: 'gemini-ovo://playbooks/unknown' },
    { uri: 'gemini-ovo://playbooks/GATHER' },
    { uri: 'gemini-ovo://playbooks/gather/' },
    { uri: 'gemini-ovo://playbooks/gather/extra' },
    { uri: 'gemini-ovo://playbooks/gather?debug=1' },
    { uri: 'gemini-ovo://playbooks/gather#top' },
    { uri: 'gemini-ovo://playbooks/../guide' },
    { uri: 'gemini-ovo://playbooks/..%2Fguide' },
    { uri: 'gemini-ovo://playbooks/summary/extra' },
    { uri: 'gemini-ovo://playbooks%2Fgather' },
    { uri: 'gemini-ovo://playbooks/__proto__' },
    { uri: 'gemini-ovo://playbooks/constructor' },
    { uri: 'gemini-ovo://playbooks/toString' },
    { uri: 'gemini-ovo://playbooks/hasOwnProperty' },
  ];

  for (const params of invalidParams) {
    const res = await rig.rpc('resources/read', params);
    assert.equal(res.error?.code, -32602, `expected -32602 for ${JSON.stringify(params)}, got ${JSON.stringify(res)}`);
  }
});

test('initialize instructions and guide advertise on-demand playbook discovery without embedding schemas in init', async (t) => {
  const rig = createOfflineBridgeRig(t);
  const initRes = await rig.init();
  const instructions = initRes.result.instructions;

  assert.ok(instructions.includes('gemini-ovo://playbooks/summary'));
  assert.ok(instructions.includes('gemini-ovo://playbooks/<id>'));
  assert.ok(instructions.includes('gemini-ovo://playbooks'));
  assert.equal(instructions.includes('paramsSchema'), false, 'init must not embed full playbook schemas');
  assert.equal(instructions.includes('maxBreakBudget'), false, 'init must not embed playbook param keys');

  const guideRes = await rig.rpc('resources/read', { uri: 'gemini-ovo://guide' });
  const guide = guideRes.result.contents[0].text;
  assert.ok(guide.includes('gemini-ovo://playbooks/summary'));
  assert.ok(guide.includes('gemini-ovo://playbooks/<id>'));
  assert.ok(guide.includes('gemini-ovo://playbooks'));
  for (const id of PLAYBOOK_IDS) {
    assert.ok(guide.includes(`\`${id}\``), `guide missing playbook ${id}`);
  }
});

test('real stdio bridge CLI serves playbook summary, detail, full catalog, and errors offline without daemon or game', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'gemini-ovo-pb-cli-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dataDir = join(home, '.gemini-ovo');
  mkdirSync(dataDir);

  const frames = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {} } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'resources/list', params: {} },
    { id: 3, method: 'resources/templates/list', params: {} },
    { id: 4, method: 'resources/read', params: { uri: 'gemini-ovo://playbooks/summary' } },
    { id: 5, method: 'resources/read', params: { uri: 'gemini-ovo://playbooks/gather' } },
    { id: 6, method: 'resources/read', params: { uri: 'gemini-ovo://playbooks/travel' } },
    { id: 7, method: 'resources/read', params: { uri: 'gemini-ovo://playbooks' } },
    { id: 8, method: 'resources/read', params: { uri: 'gemini-ovo://playbooks/no-such-playbook' } },
    { id: 9, method: 'resources/read', params: { uri: 'gemini-ovo://playbooks/../guide' } },
  ];

  const run = spawnSync(process.execPath, [cliPath], {
    cwd: home,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 10000,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      GEMINI_OVO_NO_AUTOSTART: '1',
      GEMINI_OVO_SECRET_PATH: join(dataDir, 'daemon.key'),
    },
    input: frames.map((f) => JSON.stringify({ jsonrpc: '2.0', ...f }) + '\n').join(''),
  });
  assert.equal(run.status, 0, run.error?.message ?? run.stderr);

  const replies = new Map(
    run.stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => {
        const msg = JSON.parse(line);
        return [msg.id, msg];
      }),
  );

  assert.ok(replies.get(2).result.resources.some((r) => r.uri === 'gemini-ovo://playbooks/summary'));
  assert.ok(replies.get(3).result.resourceTemplates.some((tpl) => tpl.uriTemplate === 'gemini-ovo://playbooks/{id}'));

  const summary = JSON.parse(replies.get(4).result.contents[0].text);
  const gather = JSON.parse(replies.get(5).result.contents[0].text);
  const travel = JSON.parse(replies.get(6).result.contents[0].text);
  const full = JSON.parse(replies.get(7).result.contents[0].text);

  assert.equal(summary.playbooks.length, PLAYBOOK_IDS.length);
  assert.deepEqual(gather.playbook, full.playbooks.find((p) => p.id === 'gather'));
  assert.deepEqual(travel.playbook, full.playbooks.find((p) => p.id === 'travel'));
  assert.equal(replies.get(8).error?.code, -32602);
  assert.equal(replies.get(9).error?.code, -32602);
});
