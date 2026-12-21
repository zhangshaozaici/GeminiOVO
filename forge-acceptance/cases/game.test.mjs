// Exercise the packaged JAR via MCP. Only the fixture controls the isolated world.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { startIsolatedForgeServer, stopIsolatedForgeServer, snapshotDirectory, assertDirectoryUnchanged } from '../lib/env-runner.mjs';
import { HarnessClient, countItem, posKey } from '../lib/harness-client.mjs';
import { McpClient, waitForJobSettled, waitUntil } from '../lib/mcp-client.mjs';

const sourceDir = process.env.GEMINI_OVO_ACCEPTANCE_CLEAN_FORGE_DIR;
const jarPath = process.env.GEMINI_OVO_ACCEPTANCE_JAR;
const owner = '51111111-1111-4111-8111-111111111111';
const stranger = '59999999-9999-4999-8999-999999999999';
const iron = 'minecraft:iron_ingot';
const pos = (x, z = 0) => ({ x, y: 64, z });
const chest = pos(2);
const stack = (count, slot = 0) => ({ item_id: iron, count, slot });
const box = (where, count) => ({ pos: where, block_id: 'minecraft:chest', items: [stack(count)] });
const pause = ticks => ({ id: 'wait', type: 'wait', ticks });
const transfer = (direction, count, where = chest) => ({
  id: direction + posKey(where), type: 'transfer_item', direction, count, pos: where, item_id: iron,
});

let server, client, world, original, seq = 0;
const call = (tool, args = {}) => client.callTool(tool, args);
const status = () => call('companion_status');
const submit = steps => call('plan_submit', { request_id: 'game-' + ++seq, steps });
const query = job => call('plan_query', { job_id: job.job_id });
const settle = job => waitForJobSettled(client, { job_id: job.job_id });
const ownerSays = text => world.injectChat(owner, 'Owner', text);

async function boot(reuseWorkDir) {
  server = await startIsolatedForgeServer({ sourceDir, jarPath, reuseWorkDir, label: 'core-ci', worldName: 'isolated-ci' });
  world = new HarnessClient(server.endpoint);
  client = new McpClient(server.endpoint);
  assert.equal((await client.initialize('forge-ci')).status, 200);
}
async function shutdown(cleanup) {
  if (!server) return;
  try { await client?.closeSession(); }
  finally {
    const exit = await stopIsolatedForgeServer(server, { cleanup });
    server = null;
    assert.equal(exit.exitCode, 0);
  }
}

before(async () => {
  assert.ok(sourceDir && jarPath, 'Set GEMINI_OVO_ACCEPTANCE_CLEAN_FORGE_DIR and run the Gradle liveCheck task');
  original = snapshotDirectory(sourceDir);
  await boot();
});
after(async () => {
  try { await shutdown(true); }
  finally { if (original) assertDirectoryUnchanged(sourceDir, original); }
});
beforeEach(async () => {
  // The sleep scenario sets night and the suite reuses this world across restarts.
  // Start each scenario in daylight so unrelated hostile encounters do not move the companion.
  await world.invoke('set_time_of_day', { time: 1000 });
  await world.resetArena(pos(0), 20);
  await world.bindOwner({ owner_uuid: owner, owner_name: 'Owner', pos: pos(-3) });
  if ((await status()).stopped) {
    await ownerSays('继续');
    assert.equal((await status()).stopped, false);
  }
  await call('companion_join');
  await world.setCompanionInventory({ items: [] });
});

async function stock() {
  const t = await world.inspectTruth({ check_companion: true, container_positions: [chest] });
  return [countItem(t.containers[posKey(chest)].items, iron), countItem(t.companion.inventory, iron)];
}

async function openBox() {
  await world.setBlocks([box(chest, 12)]);
  const move = await submit([{ id: 'walk', type: 'move_to', target: chest, range: 2.5 },
    { id: 'open', type: 'open_container', pos: chest }]);
  assert.equal((await settle(move)).status, 'completed');
}

test('host-only binding and fresh owner confirmation after stop', async () => {
  await world.spawnPlayer({ uuid: stranger, name: 'Visitor', pos: pos(3, 2) });
  await world.injectChat(stranger, 'Visitor', '停');
  const { companion_name } = await status();
  server.sendConsoleCommand('execute as ' + companion_name + ' run geminiovo bind');
  await delay(500);
  assert.equal((await status()).owner_uuid, owner);
  assert.equal((await status()).stopped, false);
  await ownerSays('停');
  await assert.rejects(call('resume', { owner_confirmed: true, confirmation_source: 'bound_owner' }),
    { errorCode: 'UNAUTHORIZED' });
  await world.injectChat(stranger, 'Visitor', '继续');
  assert.equal((await status()).stopped, true);
  await ownerSays('继续');
  assert.equal((await status()).stopped, false);
});

test('private double chest hides both halves; a distant query loads no chunk', async () => {
  const halves = [pos(4), pos(5)];
  await world.setBlocks(halves.map((p, i) => ({ ...box(p, 3), facing: 'north', chest_type: i ? 'right' : 'left' })));
  const read = async p => (await call('observe', { scope: 'container', block_pos: p })).container;
  assert.equal((await read(halves[1])).access, 'allowed');
  await call('protection', { action: 'set_private_chest', pos: halves[0] });
  for (const p of halves) {
    const result = await read(p);
    assert.equal(result.access, 'private_denied');
    assert.ok(result.items == null || result.items.length === 0);
  }
  const loaded = async () => (await world.inspectTruth({ chunk_coords: [{ cx: 120, cz: 120 }] })).chunks['120,120'].loaded;
  assert.equal(await loaded(), false);
  assert.equal((await read(pos(1928, 1928))).state, 'unloaded');
  assert.equal(await loaded(), false);
});

test('queued movement and two chests deliver 12 + 8 to the moving owner exactly once', async () => {
  const a = pos(6), b = pos(6, 6);
  await world.setBlocks([box(a, 12), box(b, 8), { pos: pos(3), block_id: 'minecraft:stone' }]);
  const take = (where, count) => [{ id: 'move', type: 'move_to', target: where, range: 2.5 },
    { id: 'open', type: 'open_container', pos: where }, transfer('take', count, where),
    { id: 'close', type: 'close_container' }];
  const first = await submit(take(a, 12));
  const second = await submit([...take(b, 8), { id: 'deliver', type: 'deliver_to_owner', item_id: iron, count: 20 }]);
  assert.equal((await status()).active_job_id, first.job_id);
  await world.movePlayer(owner, pos(-9, 7));
  assert.equal((await settle(first)).receipt.taken_count, 12);
  const result = await settle(second);
  assert.equal(result.receipt.delivered_count, 20);
  const truth = await world.inspectTruth({ player_uuids: [owner], container_positions: [a, b] });
  assert.equal(countItem(truth.players[owner].inventory, iron), 20);
  for (const p of [a, b]) assert.equal(countItem(truth.containers[posKey(p)].items, iron), 0);
});

test('duplicate request cannot take twice; a real PUT returns the two items', async () => {
  await openBox();
  const args = { request_id: 'once-only', steps: [transfer('take', 2)] };
  const originalJob = await call('plan_submit', args);
  assert.equal((await settle(originalJob)).receipt.taken_count, 2);
  const retry = await call('plan_submit', args);
  assert.equal(retry.job_id, originalJob.job_id);
  assert.equal(retry.deduplicated, true);
  assert.deepEqual(await stock(), [10, 2]);
  const back = await settle(await submit([transfer('put', 2)]));
  assert.equal(back.receipt.put_count, 2);
  assert.deepEqual(await stock(), [12, 0]);
});

test('capacity limits a take to two; the shortfall stays visible', async () => {
  await world.setCompanionInventory({ leave_free_capacity_for: { item_id: iron, max_count: 2 } });
  await world.setBlocks([box(chest, 64)]);
  const [before, inventory] = await stock();
  assert.equal(before, 64);
  const job = await submit([{ id: 'open', type: 'open_container', pos: chest },
    { ...transfer('take', 64), allow_partial: true }]);
  const { receipt } = await settle(job);
  assert.deepEqual(await stock(), [62, inventory + 2]);
  assert.equal(receipt.taken_count, 2);
  assert.equal(receipt.deficit_count, 62);
});

test('ordinary shortage does not block independent work in the queue', async () => {
  await world.setBlocks([box(chest, 12)]);
  const missing = await submit([pause(6), { id: 'open', type: 'open_container', pos: chest },
    { ...transfer('take', 1), item_id: 'minecraft:diamond', allow_partial: false }]);
  const next = await submit([transfer('take', 2)]);
  assert.equal((await settle(missing)).pause_reason, 'insufficient_stock');
  assert.equal((await settle(next)).status, 'completed');
  assert.deepEqual(await stock(), [10, 2]);
});

test('death invalidates a running plan; respawn retains the companion identity', async () => {
  const id = (await status()).companion_uuid;
  const job = await submit([pause(400)]);
  assert.equal((await world.damageCompanion(100, true)).alive, false);
  assert.equal((await settle(job)).status, 'invalidated');
  assert.equal((await world.respawnCompanion()).companion_uuid, id);
  assert.equal((await status()).active_job_id, null);
});

async function holdTransfer(t) {
  await openBox();
  await world.packetFault({ mode: 'hold', match: 'container_sync' });
  t.after(() => world.packetFault({ mode: 'normal' }));
  const job = await submit([transfer('take', 2), { id: 'close', type: 'close_container' }]);
  await waitUntil(async () => (await query(job)).pause_reason === 'unknown_effects',
    { timeoutMs: 7000, label: 'real transfer timed out while sync was held' });
  assert.deepEqual(await stock(), [10, 2]);
  return job;
}

test('plan_modify cannot touch inventory blocked by another unresolved transfer', async t => {
  await holdTransfer(t);
  const job = await submit([pause(20)]);
  await waitUntil(async () => (await query(job)).status === 'waiting', { label: 'independent wait started' });
  const { payload } = await client.callToolRaw('plan_modify', {
    job_id: job.job_id, expected_rev: job.plan_rev, tail_steps: [transfer('put', 1)],
  });
  assert.ok(payload && typeof payload.ok === 'boolean');
  if (!payload.ok) assert.match(payload.error_code, /UNRESOLVED|CONFLICT|BLOCKED|UNKNOWN/);
  const tick = async () => (await call('observe', { scope: 'inventory' })).observed_at_tick;
  const start = await tick();
  await waitUntil(async () => (await tick()) >= start + 30, { label: 'wait and dispatch window' });
  assert.deepEqual(await stock(), [10, 2], 'Do not submit another PUT while the TAKE is unresolved');
  assert.equal((await query(job)).receipt.operations.length, 0);
});

test('late proof resumes the original plan without taking a second time', async t => {
  const job = await holdTransfer(t);
  await world.packetFault({ mode: 'release', duplicate_count: 2 });
  await waitUntil(async () => (await query(job)).receipt.effects === 'confirmed', { label: 'late proof received' });
  await waitUntil(async () => (await query(job)).status === 'completed',
    { timeoutMs: 4500, label: 'original job finishes its remaining close step after confirmation' });
  assert.deepEqual(await stock(), [10, 2]);
  assert.equal((await query(job)).receipt.taken_count, 2);
});

test('same-world restart preserves stop and pending work until owner confirmation', async () => {
  const job = await submit([pause(500)]);
  await ownerSays('停');
  const prior = await status();
  assert.equal(prior.stopped, true);
  assert.ok(prior.stopped_todo_job_ids.includes(job.job_id));
  const dir = server.workDir;
  await shutdown(false);
  await boot(dir);
  const loaded = await status();
  assert.equal(loaded.world_id, prior.world_id);
  assert.equal(loaded.stopped, true, 'Restart must not substitute for an owner confirmation');
  assert.ok(loaded.stopped_todo_job_ids.includes(job.job_id));
  await call('companion_join');
  await assert.rejects(submit([pause(2)]), { errorCode: 'STOP_LOCKED' });
  await ownerSays('继续');
  assert.equal((await status()).stopped, false);
  assert.equal((await status()).active_job_id, null);
});

test('double-chest partner and omitted-pos transfers are blocked by unresolved op while unrelated chest proceeds', async t => {
  const gold = 'minecraft:gold_ingot';
  const emerald = 'minecraft:emerald';
  const left = pos(4), right = pos(5), other = pos(8);
  await world.setBlocks([
    {
      pos: left,
      block_id: 'minecraft:chest',
      facing: 'north',
      chest_type: 'left',
      items: [{ item_id: iron, count: 12, slot: 0 }, { item_id: gold, count: 5, slot: 1 }],
    },
    { pos: right, block_id: 'minecraft:chest', facing: 'north', chest_type: 'right', items: [] },
    { pos: other, block_id: 'minecraft:chest', items: [{ item_id: emerald, count: 4, slot: 0 }] },
  ]);
  await world.setCompanionInventory({ items: [{ item_id: gold, count: 2, slot: 0 }] });

  const open = await submit([
    { id: 'walk-left', type: 'move_to', target: left, range: 2.5 },
    { id: 'open-left', type: 'open_container', pos: left },
  ]);
  assert.equal((await settle(open)).status, 'completed');

  const doubleStock = async () => {
    const truth = await world.inspectTruth({ check_companion: true, container_positions: [left, right, other] });
    const doubleItems = [...truth.containers[posKey(left)].items, ...truth.containers[posKey(right)].items];
    return {
      chestIron: countItem(doubleItems, iron),
      invIron: countItem(truth.companion.inventory, iron),
      chestGold: countItem(doubleItems, gold),
      invGold: countItem(truth.companion.inventory, gold),
      otherEmerald: countItem(truth.containers[posKey(other)].items, emerald),
      invEmerald: countItem(truth.companion.inventory, emerald),
    };
  };

  await world.packetFault({ mode: 'hold', match: 'container_sync' });
  t.after(() => world.packetFault({ mode: 'normal' }));
  const held = await submit([transfer('take', 2, left), { id: 'close', type: 'close_container' }]);
  await waitUntil(async () => (await query(held)).pause_reason === 'unknown_effects',
    { timeoutMs: 7000, label: 'double-chest transfer timed out while sync was held' });
  // Drop the held packets so the double-chest op stays unresolved while unrelated emerald sync packets flow normally.
  await world.packetFault({ mode: 'normal' });
  assert.deepEqual(await doubleStock(), {
    chestIron: 10, invIron: 2, chestGold: 5, invGold: 2, otherEmerald: 4, invEmerald: 0,
  });

  const waiter = await submit([pause(20)]);
  await waitUntil(async () => (await query(waiter)).status === 'waiting', { label: 'waiting job started' });
  const mod = await client.callToolRaw('plan_modify', {
    job_id: waiter.job_id,
    expected_rev: waiter.plan_rev,
    tail_steps: [{ id: 'partner-put', type: 'transfer_item', direction: 'put', item_id: gold, count: 1, pos: right }],
  });
  assert.ok(mod.payload && typeof mod.payload.ok === 'boolean');
  if (!mod.payload.ok) {
    assert.match(mod.payload.error_code, /UNRESOLVED|CONFLICT|BLOCKED|UNKNOWN/);
  }
  await settle(waiter);
  assert.equal((await query(waiter)).receipt.operations.length, 0);

  const omitted = await submit([{ id: 'omitted', type: 'transfer_item', direction: 'put', item_id: iron, count: 1 }]);
  assert.notEqual((await status()).active_job_id, omitted.job_id);
  assert.equal((await query(omitted)).status, 'queued');

  // Unrelated chest transfer omits close_container because static checkCloseContainer still sees the prior open pos.
  const unrelated = await submit([
    { id: 'walk-other', type: 'move_to', target: other, range: 2.5 },
    { id: 'open-other', type: 'open_container', pos: other },
    { id: 'take-other', type: 'transfer_item', direction: 'take', item_id: emerald, count: 1, pos: other },
  ]);
  const unrelatedResult = await settle(unrelated);
  assert.equal(unrelatedResult.status, 'completed');
  assert.equal(unrelatedResult.receipt.taken_count, 1);

  assert.equal((await query(omitted)).status, 'queued');
  assert.equal((await query(omitted)).receipt.operations.length, 0);
  assert.deepEqual(await doubleStock(), {
    chestIron: 10, invIron: 2, chestGold: 5, invGold: 2, otherEmerald: 3, invEmerald: 1,
  });
});

test('reusing request_id with changed priority returns REQUEST_CONFLICT via MCP', async () => {
  await openBox();
  const first = await call('plan_submit', {
    request_id: 'prio-conflict-1',
    priority: 'normal',
    steps: [transfer('take', 2)],
  });
  assert.equal((await settle(first)).receipt.taken_count, 2);
  assert.deepEqual(await stock(), [10, 2]);

  const conflict = await client.callToolRaw('plan_submit', {
    request_id: 'prio-conflict-1',
    priority: 'urgent',
    steps: [transfer('take', 2)],
  });
  assert.equal(conflict.payload.ok, false);
  assert.equal(conflict.payload.error_code, 'REQUEST_CONFLICT');
  assert.deepEqual(await stock(), [10, 2]);
});

test('stopping a paused job prevents late proof from resuming it', async t => {
  const job = await holdTransfer(t);
  await ownerSays('停');
  assert.equal((await query(job)).status, 'stopped');
  assert.equal((await status()).stopped, true);

  await world.packetFault({ mode: 'release', duplicate_count: 2 });
  await waitUntil(async () => (await query(job)).receipt.effects === 'confirmed', { label: 'late proof received' });
  const afterProof = await query(job);
  assert.ok(afterProof.receipt.operations.some(op => op.late_evidence_applied === true),
    'expected late_evidence_applied=true on stopped job receipt');
  assert.equal(afterProof.status, 'stopped');
  assert.equal((await status()).active_job_id, null);

  await ownerSays('继续');
  assert.equal((await status()).stopped, false);
  assert.equal((await status()).active_job_id, null);
  assert.equal((await query(job)).status, 'stopped');
  assert.deepEqual(await stock(), [10, 2]);
});

test('unresolved transfer persists across same-world restart and clears after verified observe', async t => {
  const emerald = 'minecraft:emerald';
  const emeraldChest = pos(8);
  await holdTransfer(t);
  const priorWorldId = (await status()).world_id;
  const dir = server.workDir;
  await shutdown(false);
  await boot(dir);
  await call('companion_join');

  const loaded = await status();
  assert.equal(loaded.world_id, priorWorldId);
  assert.ok(loaded.unresolved_ops.length >= 1, 'unresolved op must survive same-world restart');
  assert.deepEqual(await stock(), [10, 2]);

  await world.setBlocks([{ pos: emeraldChest, block_id: 'minecraft:chest', items: [{ item_id: emerald, count: 4, slot: 0 }] }]);
  const unrelated = await submit([
    { id: 'walk-e', type: 'move_to', target: emeraldChest, range: 2.5 },
    { id: 'open-e', type: 'open_container', pos: emeraldChest },
    { id: 'take-e', type: 'transfer_item', direction: 'take', item_id: emerald, count: 1, pos: emeraldChest },
  ]);
  const unrelatedRes = await settle(unrelated);
  assert.equal(unrelatedRes.status, 'completed');
  assert.equal(unrelatedRes.receipt.taken_count, 1);

  const waiter = await submit([pause(20)]);
  await waitUntil(async () => (await query(waiter)).status === 'waiting', { label: 'post-restart wait started' });
  const { payload } = await client.callToolRaw('plan_modify', {
    job_id: waiter.job_id,
    expected_rev: waiter.plan_rev,
    tail_steps: [transfer('put', 1, chest)],
  });
  assert.equal(payload.ok, false);
  assert.match(payload.error_code, /UNRESOLVED|CONFLICT|BLOCKED|UNKNOWN/);
  await settle(waiter);
  assert.deepEqual(await stock(), [10, 2]);

  await call('observe', { scope: 'container', block_pos: chest });
  await call('observe', { scope: 'inventory' });
  assert.equal((await status()).unresolved_ops.length, 0);

  const putBack = await submit([
    { id: 'walk-back', type: 'move_to', target: chest, range: 2.5 },
    { id: 'open-back', type: 'open_container', pos: chest },
    transfer('put', 1, chest),
  ]);
  const putRes = await settle(putBack);
  assert.equal(putRes.status, 'completed');
  assert.equal(putRes.receipt.put_count, 1);
  assert.deepEqual(await stock(), [11, 1]);
});

test('dimension-isolated protection rejects unknown dims and keeps same coords distinct across dimensions', async () => {
  const shared = pos(4, 2);
  await world.setBlocks([box(shared, 5)]);
  await call('protection', { action: 'set_private_chest', dimension: 'minecraft:the_nether', pos: shared });
  await call('protection', { action: 'set_zone', dimension: 'minecraft:the_nether', name: 'nether_vault', min: pos(0, 0), max: pos(10, 10) });

  const overworldRead = (await call('observe', { scope: 'container', block_pos: shared })).container;
  assert.equal(overworldRead.access, 'allowed');
  assert.equal(countItem(overworldRead.items, iron), 5);

  await call('protection', { action: 'set_private_chest', dimension: 'minecraft:overworld', pos: shared });
  const blockedRead = (await call('observe', { scope: 'container', block_pos: shared })).container;
  assert.equal(blockedRead.access, 'private_denied');

  await assert.rejects(
    call('protection', { action: 'set_private_chest', dimension: 'minecraft:not_a_dim', pos: shared }),
    { errorCode: 'INVALID_PARAMS' }
  );
  await assert.rejects(
    call('observe', { scope: 'container', dimension: 'minecraft:not_a_dim', block_pos: shared }),
    { errorCode: 'INVALID_PARAMS' }
  );
});

test('observe menu, memory clues with instant privacy purge, and paginated catalog summary vs full', async () => {
  const c = pos(4, 0);
  const f = pos(4, 2);
  await world.setBlocks([
    box(c, 7),
    {
      pos: f,
      block_id: 'minecraft:furnace',
      facing: 'south',
      items: [
        { item_id: 'minecraft:iron_ore', count: 1, slot: 0 },
        { item_id: 'minecraft:coal', count: 2, slot: 1 },
      ],
    },
  ]);

  // 1. Memory records clue on allowed observe(container), always marked is_live_stock=false, purged on set_private_chest
  const obsC = (await call('observe', { scope: 'container', block_pos: c })).container;
  assert.equal(obsC.access, 'allowed');
  const memBefore = (await call('observe', { scope: 'memory', item_filter: iron })).memory;
  assert.equal(memBefore.is_live_stock, false);
  assert.ok(memBefore.entries.some(e => posKey(e.pos) === posKey(c) && e.is_live_stock === false));

  await call('protection', { action: 'set_private_chest', pos: c });
  const memAfter = (await call('observe', { scope: 'memory', item_filter: iron })).memory;
  assert.equal(memAfter.entries.some(e => posKey(e.pos) === posKey(c)), false, 'Memory clue must purge immediately on protection change');

  // 2. Menu observation on vanilla furnace reports real DataSlot entries and slot rules
  const openF = await submit([
    { id: 'mf', type: 'move_to', target: f, range: 2.5 },
    { id: 'of', type: 'open_container', pos: f },
  ]);
  assert.equal((await settle(openF)).status, 'completed');
  await delay(300); // allow furnace tick to update burn/cook DataSlots
  const menu = (await call('observe', { scope: 'menu' })).menu;
  assert.equal(menu.menu_open, true);
  assert.ok(menu.menu_generation > 0);
  assert.ok(menu.slots.some(s => s.owner_kind === 'container' && s.index === 0));
  assert.ok(menu.slots.some(s => s.owner_kind === 'player'));
  assert.equal(menu.progress_known, 'known');
  assert.ok(Object.keys(menu.data_slots).length >= 1, 'Expected furnace DataSlot packets');

  // 3. Catalog summary vs full bytes
  const sumRes = await call('observe', { scope: 'catalog', kind: 'items', query: 'planks', detail: 'summary', limit: 32 });
  const fullRes = await call('observe', { scope: 'catalog', kind: 'items', query: 'planks', detail: 'full', limit: 32 });
  assert.equal(sumRes.catalog.detail, 'summary');
  assert.equal(fullRes.catalog.detail, 'full');
  assert.ok(sumRes.catalog.total_matched >= 4);
  assert.ok(Buffer.byteLength(JSON.stringify(sumRes), 'utf8') < Buffer.byteLength(JSON.stringify(fullRes), 'utf8'));
});

test('menu_click transfers on safe storage, rejects stale menu_gen, and pauses ambiguous_slot on furnace', async () => {
  await openBox();
  const m1 = (await call('observe', { scope: 'menu' })).menu;
  const clickOk = await submit([
    { id: 'mc-take', type: 'menu_click', slot_index: 0, button: 0, click_type: 'QUICK_MOVE', expected_menu_gen: m1.menu_generation },
  ]);
  const okRes = await settle(clickOk);
  assert.equal(okRes.status, 'completed');
  assert.equal(okRes.receipt.effects, 'confirmed');
  assert.deepEqual(await stock(), [0, 12]);

  // Stale expected_menu_gen MUST reject with 0 mutation
  const stale = await submit([
    { id: 'mc-stale', type: 'menu_click', slot_index: 0, button: 0, click_type: 'QUICK_MOVE', expected_menu_gen: m1.menu_generation + 999 },
  ]);
  const staleRes = await settle(stale);
  assert.notEqual(staleRes.status, 'completed');
  assert.deepEqual(await stock(), [0, 12]);

  // Ambiguous non-storage slot on vanilla furnace pauses with pause_reason='ambiguous_slot' and 0 mutation
  const f = pos(4, 2);
  await world.setBlocks([{
    pos: f,
    block_id: 'minecraft:furnace',
    facing: 'south',
    items: [{ item_id: 'minecraft:iron_ingot', count: 3, slot: 2 }],
  }]);
  const openF = await submit([
    { id: 'mf', type: 'move_to', target: f, range: 2.5 },
    { id: 'of', type: 'open_container', pos: f },
  ]);
  assert.equal((await settle(openF)).status, 'completed');
  const fm = (await call('observe', { scope: 'menu' })).menu;
  const ambig = await submit([
    { id: 'mc-ambig', type: 'menu_click', slot_index: 2, button: 0, click_type: 'QUICK_MOVE', expected_menu_gen: fm.menu_generation },
  ]);
  const ambigRes = await settle(ambig);
  assert.equal(ambigRes.status, 'paused');
  assert.equal(ambigRes.pause_reason, 'ambiguous_slot');
  const fTruth = await world.inspectTruth({ container_positions: [f] });
  assert.equal(countItem(fTruth.containers[posKey(f)].items, iron), 3, 'Ambiguous slot click must not mutate furnace');
});

test('break_block, place_block, use_block, select_hotbar, and use_item obey budgets, protection, and real packets', async () => {
  const stonePos = pos(2, 0);
  const placePos = pos(2, 1);
  const doorPos = pos(2, -2);
  const protPos = pos(3, 0);
  await world.setBlocks([
    { pos: stonePos, block_id: 'minecraft:dirt' },
    { pos: protPos, block_id: 'minecraft:dirt' },
    { pos: doorPos, block_id: 'minecraft:oak_door', facing: 'west', half: 'lower', open: false },
    { pos: { x: doorPos.x, y: 65, z: doorPos.z }, block_id: 'minecraft:oak_door', facing: 'west', half: 'upper', open: false },
  ]);
  await world.setCompanionInventory({
    items: [
      { slot: 0, item_id: 'minecraft:cobblestone', count: 2 },
      { slot: 2, item_id: 'minecraft:snowball', count: 2 },
    ],
  });
  await call('protection', { action: 'set_zone', name: 'no_break', min: protPos, max: protPos });

  // Break dirt with break_budget=1 (and confirm second break pauses BUDGET_EXHAUSTED)
  const brk = await call('plan_submit', {
    request_id: 'world-brk-' + ++seq,
    budget: { max_steps: 8, max_ticks: 400, break_budget: 1, place_budget: 0 },
    steps: [
      { id: 'b1', type: 'break_block', pos: stonePos, face: 'up' },
      { id: 'b2', type: 'break_block', pos: pos(2, 2), face: 'up' },
    ],
  });
  const brkRes = await settle(brk);
  assert.equal(brkRes.pause_reason, 'budget_exhausted', `Expected second break to exhaust budget: ${JSON.stringify(brkRes)}`);
  assert.equal(brkRes.receipt.effects, 'confirmed');
  const afterBrk = await world.inspectTruth({ container_positions: [stonePos] });
  assert.equal(afterBrk.containers[posKey(stonePos)].block_id, 'minecraft:air');

  // Protected block break denied
  const denyBrk = await call('plan_submit', {
    request_id: 'world-brk-deny-' + ++seq,
    budget: { max_steps: 4, max_ticks: 200, break_budget: 1, place_budget: 0 },
    steps: [{ id: 'bp', type: 'break_block', pos: protPos, face: 'up' }],
  });
  assert.equal((await settle(denyBrk)).pause_reason, 'protection_denied');
  assert.equal((await world.inspectTruth({ container_positions: [protPos] })).containers[posKey(protPos)].block_id, 'minecraft:dirt');

  // select_hotbar(0) + place_block with place_budget=1
  const plc = await call('plan_submit', {
    request_id: 'world-plc-' + ++seq,
    budget: { max_steps: 8, max_ticks: 200, break_budget: 0, place_budget: 1 },
    steps: [
      { id: 'sel0', type: 'select_hotbar', hotbar_slot: 0 },
      { id: 'p1', type: 'place_block', pos: placePos, face: 'up', hand: 'main_hand' },
    ],
  });
  const plcRes = await settle(plc);
  assert.equal(plcRes.status, 'completed', `place_block failed: ${JSON.stringify(plcRes)}`);
  assert.equal(plcRes.receipt.effects, 'confirmed');
  const afterPlc = await world.inspectTruth({ check_companion: true, container_positions: [placePos] });
  assert.equal(afterPlc.containers[posKey(placePos)].block_id, 'minecraft:cobblestone');
  assert.equal(afterPlc.companion.selected_hotbar_slot, 0);

  // use_block toggles oak door open=true
  const useDoor = await submit([{ id: 'ud', type: 'use_block', pos: doorPos, face: 'west', hand: 'main_hand' }]);
  const doorRes = await settle(useDoor);
  assert.equal(doorRes.status, 'completed', `use_block door failed: ${JSON.stringify(doorRes)}`);
  assert.equal((await world.inspectTruth({ container_positions: [doorPos] })).containers[posKey(doorPos)].open, true);

  // select_hotbar(2) + use_item throws snowball & confirms slot sync
  const useSnow = await submit([
    { id: 'sel2', type: 'select_hotbar', hotbar_slot: 2 },
    { id: 'ui', type: 'use_item', hand: 'main_hand' },
  ]);
  const snowRes = await settle(useSnow);
  assert.equal(snowRes.status, 'completed', `use_item snowball failed: ${JSON.stringify(snowRes)}`);
  assert.equal(snowRes.receipt.effects, 'confirmed');
  const afterSnow = await world.inspectTruth({ check_companion: true });
  assert.equal(afterSnow.companion.selected_hotbar_slot, 2);
  assert.equal(countItem(afterSnow.companion.inventory, 'minecraft:snowball'), 1);
});

test('complex terrain navigation handles slab, stairs, wooden door vs iron door, water, ladder, drop, and temp wall', async () => {
  // 1. Slab step-up + sideways stair check + wooden door auto-open -> reach (6,64,0)
  const wDoor = pos(4, 0);
  await world.setBlocks([
    { pos: pos(2, 0), block_id: 'minecraft:oak_slab', type: 'bottom' },
    { pos: pos(3, 0), block_id: 'minecraft:oak_stairs', facing: 'north', half: 'bottom' },
    { pos: wDoor, block_id: 'minecraft:oak_door', facing: 'west', half: 'lower', open: false },
    { pos: { x: wDoor.x, y: 65, z: wDoor.z }, block_id: 'minecraft:oak_door', facing: 'west', half: 'upper', open: false },
    { pos: pos(4, -1), block_id: 'minecraft:stone' }, { pos: { x: 4, y: 65, z: -1 }, block_id: 'minecraft:stone' },
    { pos: pos(4, 1), block_id: 'minecraft:stone' }, { pos: { x: 4, y: 65, z: 1 }, block_id: 'minecraft:stone' },
  ]);
  const throughDoor = await submit([{ id: 'md', type: 'move_to', target: pos(6, 0), range: 1.8 }]);
  const doorNav = await settle(throughDoor);
  assert.equal(doorNav.status, 'completed', `slab+stair+wooden door nav failed: ${JSON.stringify(doorNav)}`);
  assert.equal((await world.inspectTruth({ container_positions: [wDoor] })).containers[posKey(wDoor)].open, true);

  // 2. Sealed iron door cage MUST block navigation (path_blocked)
  const cage = pos(0, 6);
  const ironWall = [];
  for (let dx = -1; dx <= 1; dx++) {
    for (let dz = -1; dz <= 1; dz++) {
      if (dx === 0 && dz === 0) continue;
      const bid = (dx === 0 && dz === -1) ? 'minecraft:iron_door' : 'minecraft:stone';
      if (bid === 'minecraft:iron_door') {
        ironWall.push({ pos: { x: cage.x + dx, y: 64, z: cage.z + dz }, block_id: bid, facing: 'north', half: 'lower', open: false });
        ironWall.push({ pos: { x: cage.x + dx, y: 65, z: cage.z + dz }, block_id: bid, facing: 'north', half: 'upper', open: false });
      } else {
        ironWall.push({ pos: { x: cage.x + dx, y: 64, z: cage.z + dz }, block_id: bid });
        ironWall.push({ pos: { x: cage.x + dx, y: 65, z: cage.z + dz }, block_id: bid });
      }
    }
  }
  await world.setBlocks(ironWall);
  const blocked = await submit([{ id: 'mi', type: 'move_to', target: cage, range: 1.5 }]);
  const blockedRes = await settle(blocked);
  assert.equal(blockedRes.status, 'blocked');
  assert.equal(blockedRes.pause_reason, 'path_blocked');

  // 3. Water channel crossing + ladder climb + 1-2 block drop + temporary wall detour
  await world.resetArena(pos(0), 20);
  await world.bindOwner({ owner_uuid: owner, owner_name: 'Owner', pos: pos(-3) });
  await call('companion_join');
  const plat = [];
  for (let z = -1; z <= 1; z++) {
    plat.push({ pos: { x: 2, y: 63, z }, block_id: 'minecraft:water' });
    plat.push({ pos: { x: 3, y: 63, z }, block_id: 'minecraft:water' });
  }
  plat.push({ pos: { x: 4, y: 64, z: 0 }, block_id: 'minecraft:ladder', facing: 'west' });
  plat.push({ pos: { x: 4, y: 65, z: 0 }, block_id: 'minecraft:ladder', facing: 'west' });
  plat.push({ pos: { x: 5, y: 64, z: 0 }, block_id: 'minecraft:stone' });
  plat.push({ pos: { x: 5, y: 65, z: 0 }, block_id: 'minecraft:stone' });
  plat.push({ pos: { x: 6, y: 64, z: 0 }, block_id: 'minecraft:stone' });
  await world.setBlocks(plat);
  const climb = await submit([{ id: 'mc', type: 'move_to', target: { x: 6, y: 65, z: 0 }, range: 1.8 }]);
  const climbRes = await settle(climb);
  assert.equal(climbRes.status, 'completed', `water+ladder nav failed: ${JSON.stringify(climbRes)}`);

  // 4. Live 1-2 block drop back down to stone floor + temp wall detour
  await world.setBlocks([
    { pos: { x: 8, y: 64, z: 0 }, block_id: 'minecraft:stone' },
    { pos: { x: 8, y: 65, z: 0 }, block_id: 'minecraft:stone' },
    { pos: { x: 8, y: 64, z: 1 }, block_id: 'minecraft:stone' },
    { pos: { x: 8, y: 65, z: 1 }, block_id: 'minecraft:stone' },
    { pos: { x: 8, y: 64, z: -1 }, block_id: 'minecraft:stone' },
    { pos: { x: 8, y: 65, z: -1 }, block_id: 'minecraft:stone' },
  ]);
  const dropDetour = await submit([{ id: 'mdrop', type: 'move_to', target: { x: 10, y: 64, z: 0 }, range: 1.8 }]);
  const dropRes = await settle(dropDetour);
  assert.equal(dropRes.status, 'completed', `drop+temp wall detour failed: ${JSON.stringify(dropRes)}`);
});

test('tag matching (#minecraft:planks), reservation separation, and shortage require_full vs deliver_available', async () => {
  await world.setBlocks([box(chest, 3)]);
  await world.setCompanionInventory({
    items: [
      { slot: 0, item_id: 'minecraft:oak_planks', count: 4 },
      { slot: 1, item_id: iron, count: 4 },
    ],
  });

  // 1. #minecraft:planks tag matches oak_planks while exact minecraft:spruce_planks does NOT
  const tagBranch = await submit([
    {
      id: 'b-tag',
      type: 'branch',
      condition: 'has_item:#minecraft:planks:2',
      then_steps: [{ id: 't-exact-miss', type: 'branch', condition: 'has_item:minecraft:spruce_planks:1', then_steps: [pause(1)], else_steps: [{ id: 'ok-say', type: 'say', text: 'tag_ok' }] }],
      else_steps: [{ id: 'bad-fail', type: 'transfer_item', direction: 'take', pos: chest, item_id: 'minecraft:diamond', count: 1 }],
    },
  ]);
  const tagRes = await settle(tagBranch);
  assert.equal(tagRes.status, 'completed', `Tag branch failed: ${JSON.stringify(tagRes)}`);

  // 2. ReservationLedger separates job1's 4 reserved iron from job2's unreserved view
  const job1 = await submit([
    pause(8),
    { id: 'd1', type: 'deliver_to_owner', item_id: iron, count: 4 },
  ]);
  const job2 = await submit([
    {
      id: 'b-res',
      type: 'branch',
      condition: 'has_item:minecraft:iron_ingot:1',
      then_steps: [{ id: 'unexpected', type: 'say', text: 'double_counted' }],
      else_steps: [{ id: 'reserved-ok', type: 'say', text: 'reserved_ok' }],
    },
  ]);
  assert.equal((await settle(job1)).status, 'completed');
  const job2Res = await settle(job2);
  assert.equal(job2Res.status, 'completed');
  const job2Trace = job2Res.decision_trace?.recent_decisions ?? [];
  assert.ok(
    job2Trace.some(d => d.includes('branch_else_b-res') || d.includes('reserved-ok')),
    `Expected job2 to take else_steps (reserved_ok), got trace: ${JSON.stringify(job2Trace)}`
  );

  // 3. Shortage policy: require_full pauses INSUFFICIENT_STOCK; deliver_available completes with partial & deficit
  await openBox(); // resets chest to 12 iron
  await world.setBlocks([box(chest, 3)]);
  const reqFull = await submit([
    { id: 'tf', type: 'transfer_item', direction: 'take', pos: chest, item_id: iron, count: 10, shortage_policy: 'require_full' },
  ]);
  const reqFullRes = await settle(reqFull);
  assert.equal(reqFullRes.status, 'paused');
  assert.equal(reqFullRes.pause_reason, 'insufficient_stock');

  await world.setBlocks([box(chest, 3)]);
  const avail = await submit([
    { id: 'ta', type: 'transfer_item', direction: 'take', pos: chest, item_id: iron, count: 10, shortage_policy: 'deliver_available' },
  ]);
  const availRes = await settle(avail);
  assert.equal(availRes.status, 'completed');
  assert.equal(availRes.receipt.taken_count, 3);
  assert.equal(availRes.receipt.deficit_count, 7);
});

test('craft works in both 2x2 inventory grid and nearby 3x3 crafting table', async () => {
  const table = pos(2, 0);
  await world.setBlocks([{ pos: table, block_id: 'minecraft:crafting_table' }]);
  await world.setCompanionInventory({
    items: [{ slot: 0, item_id: 'minecraft:oak_log', count: 2 }],
  });

  // 2x2 inventory craft: 2 oak_log -> 8 oak_planks
  const craft2x2 = await submit([
    { id: 'c2', type: 'craft', item_id: 'minecraft:oak_planks', count: 8 },
  ]);
  const c2Res = await settle(craft2x2);
  assert.equal(c2Res.status, 'completed', `2x2 craft failed: ${JSON.stringify(c2Res)}`);
  assert.equal(c2Res.receipt.effects, 'confirmed');
  let truth = await world.inspectTruth({ check_companion: true });
  assert.equal(countItem(truth.companion.inventory, 'minecraft:oak_planks'), 8);

  // 3x3 crafting table craft: 8 oak_planks -> 1 minecraft:chest
  const craft3x3 = await submit([
    { id: 'mt', type: 'move_to', target: table, range: 2.5 },
    { id: 'c3', type: 'craft', item_id: 'minecraft:chest', count: 1, pos: table },
  ]);
  const c3Res = await settle(craft3x3);
  assert.equal(c3Res.status, 'completed', `3x3 craft failed: ${JSON.stringify(c3Res)}`);
  assert.equal(c3Res.receipt.effects, 'confirmed');
  truth = await world.inspectTruth({ check_companion: true });
  assert.equal(countItem(truth.companion.inventory, 'minecraft:chest'), 1);
  assert.equal(countItem(truth.companion.inventory, 'minecraft:oak_planks'), 0);
});

test('smelt iron completes cleanly and wait-window interleave runs an independent chest job before returning', async () => {
  const furnace = pos(2, 0);
  const emerald = 'minecraft:emerald';
  const sideChest = pos(6, 4);
  await world.setBlocks([
    { pos: furnace, block_id: 'minecraft:furnace', facing: 'south' },
    { pos: sideChest, block_id: 'minecraft:chest', items: [{ slot: 0, item_id: emerald, count: 3 }] },
  ]);
  await world.setCompanionInventory({
    items: [
      { slot: 0, item_id: 'minecraft:raw_iron', count: 1 },
      { slot: 1, item_id: 'minecraft:coal', count: 1 },
    ],
  });

  // 1. Direct smelt step (load + cook + confirmed collect)
  const smeltJob = await call('plan_submit', {
    request_id: 'game-smelt-' + ++seq,
    budget: { max_steps: 10, max_ticks: 600, break_budget: 0, place_budget: 0 },
    steps: [
      { id: 'mf', type: 'move_to', target: furnace, range: 2.5 },
      { id: 'sm', type: 'smelt', item_id: iron, fuel_item_id: 'minecraft:coal', count: 1, pos: furnace, max_wait_ticks: 400 },
      { id: 'cf', type: 'close_container' },
    ],
  });
  const smRes = await settle(smeltJob);
  assert.equal(smRes.status, 'completed', `smelt failed: ${JSON.stringify(smRes)}`);
  assert.equal(smRes.receipt.effects, 'confirmed');
  let truth = await world.inspectTruth({ check_companion: true });
  assert.equal(countItem(truth.companion.inventory, iron), 1);

  // 2. Wait-window interleave: primary waits with allow_interleave=true while independent chest job runs & returns
  const evBefore = (await call('get_events', { after: 0 })).cursor;
  const primary = await call('plan_submit', {
    request_id: 'game-il-primary-' + ++seq,
    budget: { max_steps: 10, max_ticks: 300, break_budget: 0, place_budget: 0 },
    steps: [
      { id: 'w-il', type: 'wait', ticks: 80, allow_interleave: true },
      { id: 'done-say', type: 'say', text: 'primary_resumed' },
    ],
  });
  await waitUntil(async () => (await query(primary)).status === 'waiting', { label: 'primary entered interleave wait' });

  const sideJob = await submit([
    { id: 'ms', type: 'move_to', target: sideChest, range: 2.5 },
    { id: 'os', type: 'open_container', pos: sideChest },
    { id: 'ts', type: 'transfer_item', direction: 'take', pos: sideChest, item_id: emerald, count: 2 },
    { id: 'cs', type: 'close_container' },
  ]);
  const sideRes = await settle(sideJob);
  assert.equal(sideRes.status, 'completed', `interleaved side job failed: ${JSON.stringify(sideRes)}`);
  assert.equal(sideRes.receipt.taken_count, 2);

  const primRes = await settle(primary);
  assert.equal(primRes.status, 'completed', `primary job did not finish after interleave: ${JSON.stringify(primRes)}`);
  const evAfter = await call('get_events', { after: evBefore });
  assert.ok(evAfter.events.some(e => e.type === 'interleave_started'), `Expected interleave_started event, got: ${JSON.stringify(evAfter.events.map(e => e.type))}`);
  assert.ok(evAfter.events.some(e => e.type === 'interleave_returned'), `Expected interleave_returned event, got: ${JSON.stringify(evAfter.events.map(e => e.type))}`);
  truth = await world.inspectTruth({ check_companion: true, container_positions: [sideChest] });
  assert.equal(countItem(truth.companion.inventory, emerald), 2);
  assert.equal(countItem(truth.containers[posKey(sideChest)].items, emerald), 1);
});

test('sustained eat and defensive self-rescue obey protection and yield immediately to stop', async () => {
  // 1. Explicit eat step verified by inbound slot + health/food sync
  await world.setCompanionInventory({ items: [{ slot: 0, item_id: 'minecraft:cooked_beef', count: 3 }] });
  await world.invoke('set_companion_vitals', { health: 10, food_level: 6, saturation: 0 });
  const eatJob = await submit([{ id: 'eat1', type: 'eat', item_id: 'minecraft:cooked_beef', hand: 'main_hand' }]);
  const eatRes = await settle(eatJob);
  assert.equal(eatRes.status, 'completed', `eat failed: ${JSON.stringify(eatRes)}`);
  assert.equal(eatRes.receipt.effects, 'confirmed');
  let truth = await world.inspectTruth({ check_companion: true });
  assert.ok(truth.companion.food_level > 6, `Expected food_level > 6 after eat, got ${truth.companion.food_level}`);
  assert.equal(countItem(truth.companion.inventory, 'minecraft:cooked_beef'), 2);

  // 2. Defensive auto-eat with no active plan
  await world.invoke('set_companion_vitals', { health: 10, food_level: 6, saturation: 0 });
  await waitUntil(async () => {
    const t = await world.inspectTruth({ check_companion: true });
    return t.companion.food_level > 6 && countItem(t.companion.inventory, 'minecraft:cooked_beef') < 2;
  }, { timeoutMs: 10000, label: 'defensive self-rescue auto-eat' });

  // 3. Protected wall cage around companion: hostile/fire damage MUST NOT break protected wall; owner stop halts rescue
  const wall = [];
  for (let dx = -1; dx <= 1; dx++) {
    for (let dz = -1; dz <= 1; dz++) {
      if (dx === 0 && dz === 0) continue;
      wall.push({ pos: { x: dx, y: 64, z: dz }, block_id: 'minecraft:dirt' });
      wall.push({ pos: { x: dx, y: 65, z: dz }, block_id: 'minecraft:dirt' });
    }
  }
  await world.setBlocks(wall);
  await call('protection', { action: 'set_zone', name: 'rescue_cage', min: { x: -1, y: 64, z: -1 }, max: { x: 1, y: 65, z: 1 } });
  await world.invoke('set_companion_vitals', { health: 14, food_level: 10, on_fire_seconds: 3 });
  await delay(500);
  await ownerSays('停');
  assert.equal((await status()).stopped, true);
  assert.equal((await status()).self_rescue_kind, 'yielded_stopped');
  const wallTruth = await world.inspectTruth({ container_positions: [{ x: 1, y: 64, z: 0 }, { x: -1, y: 64, z: 0 }] });
  assert.equal(wallTruth.containers['1,64,0'].block_id, 'minecraft:dirt');
  assert.equal(wallTruth.containers['-1,64,0'].block_id, 'minecraft:dirt');
});

test('attack_entity, use_entity, sleep, and mount_entity/dismount execute with genuine survival packets', async () => {
  // 1. attack_entity refuses bound owner, succeeds on nearby cow
  const badAtk = await submit([{ id: 'atk-owner', type: 'attack_entity', entity_uuid: owner }]);
  const badAtkRes = await settle(badAtk);
  assert.notEqual(badAtkRes.status, 'completed', 'Must refuse attacking bound owner');

  const cowSpawn = await world.spawnNamedEntity('minecraft:cow', 'TargetCow', pos(2, 0));
  const atk = await submit([{ id: 'atk-cow', type: 'attack_entity', entity_uuid: cowSpawn.entity_uuid, range: 3.5 }]);
  const atkRes = await settle(atk);
  assert.equal(atkRes.status, 'completed', `attack_entity failed: ${JSON.stringify(atkRes)}`);
  assert.equal(atkRes.receipt.effects, 'confirmed');
  const cowAfter = (await world.inspectTruth({ entity_uuids: [cowSpawn.entity_uuid] })).entities[cowSpawn.entity_uuid];
  assert.ok(!cowAfter.present || cowAfter.health < 10, `Expected cow damaged, got ${JSON.stringify(cowAfter)}`);

  // 2. use_entity milks a cow with bucket in main hand
  const milkCow = await world.spawnNamedEntity('minecraft:cow', 'MilkCow', pos(-2, 1));
  await world.setCompanionInventory({ items: [{ slot: 0, item_id: 'minecraft:bucket', count: 1 }] });
  const useEnt = await submit([
    { id: 'sel-b', type: 'select_hotbar', hotbar_slot: 0 },
    { id: 'milk', type: 'use_entity', entity_uuid: milkCow.entity_uuid, hand: 'main_hand', range: 3.5 },
  ]);
  const useRes = await settle(useEnt);
  assert.equal(useRes.status, 'completed', `use_entity failed: ${JSON.stringify(useRes)}`);
  assert.equal(useRes.receipt.effects, 'confirmed');
  let truth = await world.inspectTruth({ check_companion: true });
  assert.equal(countItem(truth.companion.inventory, 'minecraft:milk_bucket'), 1);

  // 3. mount_entity + dismount on minecraft:boat
  const boat = await world.spawnNamedEntity('minecraft:boat', '', pos(2, 2));
  const mount = await submit([{ id: 'mnt', type: 'mount_entity', entity_uuid: boat.entity_uuid, range: 3.5 }]);
  const mountRes = await settle(mount);
  assert.equal(mountRes.status, 'completed', `mount_entity failed: ${JSON.stringify(mountRes)}`);
  assert.equal(mountRes.receipt.effects, 'confirmed');
  truth = await world.inspectTruth({ check_companion: true });
  assert.equal(truth.companion.is_passenger, true);

  const dismount = await submit([{ id: 'dsm', type: 'dismount' }]);
  const dsmRes = await settle(dismount);
  assert.equal(dsmRes.status, 'completed', `dismount failed: ${JSON.stringify(dsmRes)}`);
  assert.equal(dsmRes.receipt.effects, 'confirmed');
  truth = await world.inspectTruth({ check_companion: true });
  assert.equal(truth.companion.is_passenger, false);
  assert.ok(truth.companion.pos.y >= 63.5, `Expected safe dismount landing Y >= 63.5, got ${truth.companion.pos.y}`);

  // 4. sleep at night in placed bed (do NOT mutate playersSleepingPercentage)
  const bedFoot = pos(0, -2);
  const bedHead = pos(0, -3);
  await world.setBlocks([
    { pos: bedFoot, block_id: 'minecraft:red_bed', facing: 'north', part: 'foot' },
    { pos: bedHead, block_id: 'minecraft:red_bed', facing: 'north', part: 'head' },
  ]);
  await world.invoke('set_time_of_day', { time: 13000 });
  const sleepJob = await submit([
    { id: 'mb', type: 'move_to', target: bedFoot, range: 2.5 },
    { id: 'slp', type: 'sleep', pos: bedHead, max_wait_ticks: 10 },
  ]);
  const sleepRes = await settle(sleepJob);
  assert.equal(sleepRes.status, 'completed', `sleep failed: ${JSON.stringify(sleepRes)}`);
  assert.equal(sleepRes.receipt.effects, 'confirmed');
});

test('observe blocks, 3-question recipes, and schematic mask private chests without loading far chunks', async () => {
  const orePos = { x: 3, y: 60, z: 0 };
  const privChest = pos(2, 0);
  const pubChest = pos(-2, 2);
  const table = pos(1, 2);
  await world.setBlocks([
    { pos: orePos, block_id: 'minecraft:iron_ore' },
    box(privChest, 5),
    box(pubChest, 2),
    { pos: table, block_id: 'minecraft:crafting_table' },
  ]);
  await call('protection', { action: 'set_private_chest', pos: privChest });

  // 1. observe(scope="blocks") finds underground ore, skips unloaded far chunk
  const farBefore = (await world.inspectTruth({ chunk_coords: [{ cx: 120, cz: 120 }] })).chunks['120,120'].loaded;
  assert.equal(farBefore, false);
  const oreScan = (await call('observe', {
    scope: 'blocks',
    tag: 'forge:ores',
    radius: 8,
    vertical_radius: 8,
  })).blocks;
  assert.ok(oreScan.blocks.some(b => posKey(b.pos) === posKey(orePos) && b.block_id === 'minecraft:iron_ore'),
    `Expected underground iron_ore in scan: ${JSON.stringify(oreScan)}`);
  const farScan = (await call('observe', {
    scope: 'blocks',
    block_pos: pos(1928, 1928),
    tag: 'forge:ores',
    radius: 4,
  })).blocks;
  assert.equal(farScan.scanned_chunks, 0);
  assert.equal((await world.inspectTruth({ chunk_coords: [{ cx: 120, cz: 120 }] })).chunks['120,120'].loaded, false);

  // 2. observe(scope="recipes") answers 3 separate questions
  const recMiss = (await call('observe', { scope: 'recipes', item_filter: 'minecraft:chest', requested_count: 1 })).recipe_check;
  assert.equal(recMiss.recipe_exists, true);
  assert.equal(recMiss.ingredients_ready, false);
  assert.ok(recMiss.missing_ingredients.length >= 1);
  assert.equal(recMiss.workstation_required, 'crafting_table');
  assert.equal(recMiss.craftable_here, false);

  await world.setCompanionInventory({ items: [{ slot: 0, item_id: 'minecraft:oak_planks', count: 8 }] });
  const recOk = (await call('observe', { scope: 'recipes', item_filter: 'minecraft:chest', requested_count: 1 })).recipe_check;
  assert.equal(recOk.recipe_exists, true);
  assert.equal(recOk.ingredients_ready, true);
  assert.equal(recOk.craftable_here, true);
  assert.equal(posKey(recOk.nearby_workstation_pos), posKey(table));

  // 3. observe(scope="schematic") masks private chest as PRIVATE
  const schem = (await call('observe', { scope: 'schematic', radius: 3, include_terrain: true, include_menu: false })).schematic;
  assert.ok(schem.terrain_ascii && schem.terrain_ascii.length > 0);
  const flatGrid = schem.terrain_grid.flat();
  assert.ok(flatGrid.includes('PRIVATE'), `Expected PRIVATE cell in schematic grid: ${JSON.stringify(schem.terrain_grid)}`);
});

test('shared memories isolate owners, redact public chat, persist across restart, and reusable steps invalidate missing recipes', async () => {
  // 1. Save OWNER_TOLD and SHARED_EXPERIENCE memories
  const save1 = await submit([
    { id: 'sm1', type: 'save_memory', memory_key: 'base_tip', memory_source: 'owner_told', memory_summary: '把铁放在 12,64,-5 箱子有 64 个', pos: pos(12, -5) },
    { id: 'sm2', type: 'save_memory', memory_key: 'bridge_trip', memory_source: 'shared_experience', memory_summary: '一起修好了西边石桥' },
  ]);
  assert.equal((await settle(save1)).status, 'completed');

  const ownMem = (await call('observe', { scope: 'shared_memory' })).shared_memory;
  assert.equal(ownMem.entries.length, 2);
  const baseEntry = ownMem.entries.find(e => e.id === 'base_tip');
  assert.ok(baseEntry.summary.startsWith('你说过'), `Expected owner_told framing, got: ${baseEntry.summary}`);

  const pubMem = (await call('observe', { scope: 'shared_memory', public_chat: true })).shared_memory;
  const pubBase = pubMem.entries.find(e => e.id === 'base_tip');
  assert.equal(pubBase.pos, null);
  assert.ok(!pubBase.summary.includes('12,64,-5'), `Public chat leaked coordinates: ${pubBase.summary}`);
  assert.ok(!pubBase.summary.includes('64'), `Public chat leaked stock count: ${pubBase.summary}`);

  // Cross-owner isolation
  await world.bindOwner({ owner_uuid: stranger, owner_name: 'Visitor', pos: pos(-3) });
  const strangerMem = (await call('observe', { scope: 'shared_memory' })).shared_memory;
  assert.equal(strangerMem.entries.length, 0);
  await world.bindOwner({ owner_uuid: owner, owner_name: 'Owner', pos: pos(-3) });

  // 2. Save reusable step (reject menu_click; save valid craft template referencing missing recipe)
  const badTpl = await submit([
    {
      id: 'bad-rs',
      type: 'save_reusable_step',
      reusable_name: 'bad_click',
      body_steps: [{ id: 'c', type: 'menu_click', slot_index: 0 }],
    },
  ]);
  assert.equal((await settle(badTpl)).status, 'failed');

  const goodTpl = await submit([
    {
      id: 'good-rs',
      type: 'save_reusable_step',
      reusable_name: 'stale_mod_craft',
      recipe_id: 'nonexistent_mod:removed_recipe',
      body_steps: [{ id: 's1', type: 'craft', item_id: 'minecraft:oak_planks', count: 4, slot_index: 9 }],
    },
  ]);
  assert.equal((await settle(goodTpl)).status, 'completed');

  // 3. Restart same world and verify persistence + recipe invalidation
  const dir = server.workDir;
  await shutdown(false);
  await boot(dir);
  await call('companion_join');
  const afterMem = (await call('observe', { scope: 'shared_memory' })).shared_memory;
  assert.equal(afterMem.entries.length, 2, 'Shared memories must persist across same-world restart');

  const rsObs = (await call('observe', { scope: 'reusable_steps', name: 'stale_mod_craft' })).reusable_steps;
  assert.equal(rsObs.templates.length, 1);
  assert.equal(rsObs.templates[0].status, 'stale');
  assert.equal(rsObs.templates[0].usable, false);
  assert.ok(!rsObs.templates[0].steps_json.includes('slot_index'), 'Hardcoded slot_index must be stripped');

  // 4. Forget permanently removes matching memory
  const forget = await submit([{ id: 'fg1', type: 'forget_memory', memory_key: 'bridge_trip' }]);
  assert.equal((await settle(forget)).status, 'completed');
  const finalMem = (await call('observe', { scope: 'shared_memory' })).shared_memory;
  assert.equal(finalMem.entries.length, 1);
  assert.equal(finalMem.entries[0].id, 'base_tip');
});

test('opportunistic proposals reject strangers, execute approved detour once while main route runs, block post-stop late replies, and save passed replies as online-only todos', async () => {
  const emerald = 'minecraft:emerald';
  const detourChest = pos(2, 0);
  await world.setBlocks([{ pos: detourChest, block_id: 'minecraft:chest', items: [{ slot: 0, item_id: emerald, count: 2 }] }]);
  const evBefore = (await call('get_events', { after: 0 })).cursor;

  const p1 = await submit([
    {
      id: 'opp-step-1',
      type: 'propose_opportunistic',
      proposal_id: 'opp-1',
      text: 'Grab nearby emerald',
      max_wait_ticks: 200,
      detour_budget_ticks: 160,
      body_steps: [
        { id: 'd-open', type: 'open_container', pos: detourChest },
        { id: 'd-take', type: 'transfer_item', direction: 'take', pos: detourChest, item_id: emerald, count: 1 },
        { id: 'd-close', type: 'close_container' },
      ],
    },
    pause(80),
    { id: 'main-done-1', type: 'say', text: 'main_done_1' },
  ]);
  await waitUntil(async () => {
    const ev = await call('get_events', { after: evBefore });
    const q = await query(p1);
    return ev.events.some(e => e.type === 'opportunistic_proposed' && e.proposal_id === 'opp-1')
      && q.status === 'waiting';
  }, { timeoutMs: 5000, label: 'main journey kept progressing to wait while opp-1 awaits reply' });

  await world.spawnPlayer({ uuid: stranger, name: 'Visitor', pos: pos(3, 2) });
  await world.injectChat(stranger, 'Visitor', 'approve:opp-1');
  await delay(200);
  let ev = await call('get_events', { after: evBefore });
  assert.ok(ev.events.some(e => e.type === 'opportunistic_reply' && e.code === 'UNAUTHORIZED_SENDER'));
  assert.equal(countItem((await world.inspectTruth({ container_positions: [detourChest] })).containers[posKey(detourChest)].items, emerald), 2);

  await ownerSays('approve:opp-1');
  const p1Res = await settle(p1);
  assert.equal(p1Res.status, 'completed', `main journey with approved detour failed: ${JSON.stringify(p1Res)}`);
  ev = await call('get_events', { after: evBefore });
  assert.ok(ev.events.some(e => e.type === 'opportunistic_reply' && e.ok === true && e.code === 'OK' && e.detour_enqueued === true));
  assert.ok(ev.events.some(e => e.type === 'opportunistic_detour_finished' && e.proposal_id === 'opp-1'));
  let t1 = await world.inspectTruth({ check_companion: true, container_positions: [detourChest] });
  assert.equal(countItem(t1.containers[posKey(detourChest)].items, emerald), 1, 'Detour must execute exactly once');
  assert.equal(countItem(t1.companion.inventory, emerald), 1);

  // Post-stop late approval causes zero extra write even after owner resumes
  const pStop = await submit([
    {
      id: 'opp-step-stop',
      type: 'propose_opportunistic',
      proposal_id: 'opp-stop',
      text: 'Do not run after stop',
      max_wait_ticks: 200,
      detour_budget_ticks: 160,
      body_steps: [
        { id: 'ds-open', type: 'open_container', pos: detourChest },
        { id: 'ds-take', type: 'transfer_item', direction: 'take', pos: detourChest, item_id: emerald, count: 1 },
      ],
    },
    pause(80),
  ]);
  await waitUntil(async () => (await query(pStop)).status === 'waiting', { label: 'pStop waiting with pending proposal' });
  await ownerSays('停');
  assert.equal((await status()).stopped, true);
  await ownerSays('approve:opp-stop');
  await delay(200);
  await ownerSays('继续');
  assert.equal((await status()).stopped, false);
  await delay(300);
  t1 = await world.inspectTruth({ check_companion: true, container_positions: [detourChest] });
  assert.equal(countItem(t1.containers[posKey(detourChest)].items, emerald), 1, 'Post-stop late reply must cause zero write');
  assert.equal(countItem(t1.companion.inventory, emerald), 1);

  // Late reply after passing saves online-only todo and clears on owner disconnect
  const p2 = await submit([
    {
      id: 'opp-step-2',
      type: 'propose_opportunistic',
      proposal_id: 'opp-2',
      text: 'Visit cave later',
      max_wait_ticks: 200,
      body_steps: [{ id: 'visit2', type: 'say', text: 'visit_cave' }],
    },
    pause(100),
  ]);
  await waitUntil(async () => (await query(p2)).status === 'waiting', { label: 'p2 waiting before mark_opportunity_passed' });
  await world.invoke('mark_opportunity_passed', { proposal_id: 'opp-2', owner_uuid: owner });
  await ownerSays('approve:opp-2');
  await delay(200);
  const stWithTodo = await status();
  assert.ok(stWithTodo.online_only_todos.some(t => t.proposal_id === 'opp-2'),
    `Expected late approval in online_only_todos: ${JSON.stringify(stWithTodo.online_only_todos)}`);

  await world.invoke('simulate_owner_disconnect', { owner_uuid: owner });
  assert.equal((await status()).online_only_todos.length, 0);
});

test('hazard avoidance skirts lava, allow_clear uses break_budget, and protected walls are never broken', async () => {
  // 1. Lava barrier directly between (0,64,0) and (4,64,0): companion routes around safely
  await world.setBlocks([
    { pos: { x: 2, y: 63, z: 0 }, block_id: 'minecraft:lava' },
    { pos: { x: 2, y: 64, z: 0 }, block_id: 'minecraft:lava' },
  ]);
  const avoid = await submit([{ id: 'avoid-lava', type: 'move_to', target: pos(5, 0), range: 1.8 }]);
  const avoidRes = await settle(avoid);
  assert.equal(avoidRes.status, 'completed', `lava avoidance failed: ${JSON.stringify(avoidRes)}`);
  let truth = await world.inspectTruth({ check_companion: true });
  assert.equal(truth.companion.in_lava, false);
  assert.ok(truth.companion.health >= 19.5, `Expected full health avoiding lava, got ${truth.companion.health}`);

  // 2. Sealed dirt wall blocks when allow_clear=false, clears when allow_clear=true with break_budget=2
  await world.resetArena(pos(0), 20);
  await world.bindOwner({ owner_uuid: owner, owner_name: 'Owner', pos: pos(-3) });
  await call('companion_join');
  const room = [];
  for (let dx = -1; dx <= 1; dx++) {
    for (let dz = -1; dz <= 1; dz++) {
      if (dx === 0 && dz === 0) continue;
      room.push({ pos: { x: 6 + dx, y: 64, z: dz }, block_id: 'minecraft:dirt' });
      room.push({ pos: { x: 6 + dx, y: 65, z: dz }, block_id: 'minecraft:dirt' });
    }
  }
  await world.setBlocks(room);
  const noClear = await submit([{ id: 'nc', type: 'move_to', target: pos(6, 0), range: 1.2, allow_clear: false }]);
  assert.equal((await settle(noClear)).pause_reason, 'path_blocked');

  const withClear = await call('plan_submit', {
    request_id: 'game-clear-' + ++seq,
    budget: { max_steps: 6, max_ticks: 400, break_budget: 2, place_budget: 0 },
    steps: [{ id: 'wc', type: 'move_to', target: pos(6, 0), range: 1.2, allow_clear: true }],
  });
  const clearRes = await settle(withClear);
  assert.equal(clearRes.status, 'completed', `allow_clear failed: ${JSON.stringify(clearRes)}`);
  const clearedDoor = await world.inspectTruth({ container_positions: [{ x: 5, y: 64, z: 0 }, { x: 5, y: 65, z: 0 }] });
  assert.ok(
    clearedDoor.containers['5,64,0'].block_id === 'minecraft:air'
      || clearedDoor.containers['5,65,0'].block_id === 'minecraft:air',
    `Expected dirt wall cleared: ${JSON.stringify(clearedDoor.containers)}`
  );

  // 3. Protected wall refuses clearing even with allow_clear=true and break_budget=5
  await world.resetArena(pos(0), 20);
  await world.bindOwner({ owner_uuid: owner, owner_name: 'Owner', pos: pos(-3) });
  await call('companion_join');
  await world.setBlocks(room);
  await call('protection', { action: 'set_zone', name: 'prot_room', min: { x: 5, y: 64, z: -1 }, max: { x: 7, y: 65, z: 1 } });
  const protClear = await call('plan_submit', {
    request_id: 'game-prot-clear-' + ++seq,
    budget: { max_steps: 6, max_ticks: 300, break_budget: 5, place_budget: 0 },
    steps: [{ id: 'pc', type: 'move_to', target: pos(6, 0), range: 1.2, allow_clear: true }],
  });
  assert.equal((await settle(protClear)).pause_reason, 'path_blocked');
  const protTruth = await world.inspectTruth({ container_positions: [{ x: 5, y: 64, z: 0 }] });
  assert.equal(protTruth.containers['5,64,0'].block_id, 'minecraft:dirt');
});

test('R1/R2: lever block_update hold confirms only chest open packet, blocks colliding use_block, and late packet confirms lever', async t => {
  const lever = pos(2, 0);
  const boxPos = pos(2, 2);
  await world.setBlocks([
    { pos: lever, block_id: 'minecraft:lever', face: 'floor', facing: 'north', powered: false },
    box(boxPos, 4),
  ]);
  await world.packetFault({ mode: 'hold', match: 'block_update' });
  t.after(() => world.packetFault({ mode: 'normal', match: 'block_update' }));

  const leverJob = await submit([{ id: 'ul', type: 'use_block', pos: lever, face: 'up', hand: 'main_hand' }]);
  await waitUntil(async () => (await query(leverJob)).pause_reason === 'unknown_effects',
    { timeoutMs: 7000, label: 'lever use_block timed out while block_update held' });
  assert.equal((await world.inspectTruth({ container_positions: [lever] })).containers[posKey(lever)].powered, true);
  assert.equal((await query(leverJob)).receipt.effects, 'unknown');

  // R2: colliding second use_block on lever stays queued while independent chest use_block completes & confirms ONLY chest
  const colliding = await submit([{ id: 'ul-dup', type: 'use_block', pos: lever, face: 'up', hand: 'main_hand' }]);
  assert.equal((await query(colliding)).status, 'queued');

  const chestJob = await submit([{ id: 'uc', type: 'use_block', pos: boxPos, face: 'west', hand: 'main_hand' }]);
  const chestRes = await settle(chestJob);
  assert.equal(chestRes.status, 'completed', `chest use_block failed: ${JSON.stringify(chestRes)}`);
  assert.equal(chestRes.receipt.effects, 'confirmed');
  assert.equal((await query(leverJob)).receipt.effects, 'unknown', 'Chest open packet must NOT confirm lever');
  assert.equal((await query(colliding)).status, 'queued');
  assert.equal((await query(colliding)).receipt.operations.length, 0);

  // Release genuine late block_update packet (duplicated) -> confirms lever ONLY, no second toggle
  await world.packetFault({ mode: 'release', match: 'block_update', duplicate_count: 2 });
  await waitUntil(async () => (await query(leverJob)).receipt.effects === 'confirmed',
    { timeoutMs: 5000, label: 'late lever block_update confirmed lever' });
  assert.equal((await world.inspectTruth({ container_positions: [lever] })).containers[posKey(lever)].powered, true);
  assert.equal(countItem((await world.inspectTruth({ container_positions: [boxPos] })).containers[posKey(boxPos)].items, iron), 4);
});

test('R3: revoking double-chest partner masks observe(menu) and cross-dim observe(schematic); removal restores access', async () => {
  const left = pos(4, 0), right = pos(5, 0);
  await world.setBlocks([
    { pos: left, block_id: 'minecraft:chest', facing: 'north', chest_type: 'left', items: [stack(5)] },
    { pos: right, block_id: 'minecraft:chest', facing: 'north', chest_type: 'right', items: [] },
  ]);
  const open = await submit([
    { id: 'wl', type: 'move_to', target: left, range: 2.5 },
    { id: 'ol', type: 'open_container', pos: left },
  ]);
  assert.equal((await settle(open)).status, 'completed');

  const menuBefore = (await call('observe', { scope: 'menu' })).menu;
  assert.equal(menuBefore.menu_open, true);
  assert.ok(menuBefore.slots.some(s => s.item?.item_id === iron));

  const schemBefore = (await call('observe', {
    scope: 'schematic', dimension: 'minecraft:the_nether', include_menu: true, include_terrain: false,
  })).schematic;
  assert.equal(schemBefore.menu_open, true);
  assert.equal(schemBefore.menu_masked_private, false);
  assert.ok(schemBefore.menu_slots.length > 0);

  await call('protection', { action: 'set_private_chest', pos: right });
  const menuMasked = (await call('observe', { scope: 'menu' })).menu;
  assert.equal(menuMasked.menu_open, true);
  assert.equal(menuMasked.slots.length, 0);
  assert.equal(Object.keys(menuMasked.data_slots).length, 0);
  assert.equal(menuMasked.progress_known, 'unknown');

  const schemMasked = (await call('observe', {
    scope: 'schematic', dimension: 'minecraft:the_nether', include_menu: true, include_terrain: false,
  })).schematic;
  assert.equal(schemMasked.menu_open, true);
  assert.equal(schemMasked.menu_masked_private, true);
  assert.equal(schemMasked.menu_slots.length, 0);

  await call('protection', { action: 'remove_private_chest', pos: right });
  const menuRestored = (await call('observe', { scope: 'menu' })).menu;
  assert.ok(menuRestored.slots.some(s => s.item?.item_id === iron));
});

test('R4: known vanilla furnace slots 0/1 block direct PICKUP/QUICK_MOVE without scoped confirm_ambiguous + matching menu_gen', async () => {
  const furnace = pos(2, 0);
  await world.setBlocks([{
    pos: furnace,
    block_id: 'minecraft:furnace',
    facing: 'south',
    items: [
      { item_id: 'minecraft:dirt', count: 2, slot: 0 },
      { item_id: 'minecraft:coal', count: 2, slot: 1 },
    ],
  }]);
  assert.equal((await settle(await submit([{ id: 'of', type: 'open_container', pos: furnace }]))).status, 'completed');
  const fm = (await call('observe', { scope: 'menu' })).menu;

  const slot0 = await settle(await submit([
    { id: 'f0', type: 'menu_click', slot_index: 0, button: 0, click_type: 'PICKUP', expected_menu_gen: fm.menu_generation },
  ]));
  assert.equal(slot0.pause_reason, 'ambiguous_slot');

  const slot1 = await settle(await submit([
    { id: 'f1', type: 'menu_click', slot_index: 1, button: 0, click_type: 'QUICK_MOVE', expected_menu_gen: fm.menu_generation },
  ]));
  assert.equal(slot1.pause_reason, 'ambiguous_slot');

  const badGen = await settle(await submit([
    { id: 'f1-bad', type: 'menu_click', slot_index: 1, button: 0, click_type: 'QUICK_MOVE', confirm_ambiguous: true, expected_menu_gen: fm.menu_generation + 99 },
  ]));
  assert.notEqual(badGen.status, 'completed');
  let truth = await world.inspectTruth({ check_companion: true, container_positions: [furnace] });
  assert.equal(countItem(truth.containers[posKey(furnace)].items, 'minecraft:dirt'), 2);
  assert.equal(countItem(truth.containers[posKey(furnace)].items, 'minecraft:coal'), 2);

  const scopedOk = await settle(await submit([
    { id: 'f1-ok', type: 'menu_click', slot_index: 1, button: 0, click_type: 'QUICK_MOVE', confirm_ambiguous: true, expected_menu_gen: fm.menu_generation },
  ]));
  assert.equal(scopedOk.status, 'completed', `scoped furnace confirm failed: ${JSON.stringify(scopedOk)}`);
  assert.equal(scopedOk.receipt.effects, 'confirmed');
  truth = await world.inspectTruth({ check_companion: true, container_positions: [furnace] });
  assert.equal(countItem(truth.containers[posKey(furnace)].items, 'minecraft:coal'), 0);
  assert.equal(countItem(truth.companion.inventory, 'minecraft:coal'), 2);
});

test('R5: use_block holding BlockItem obeys place_budget and protected support face with zero mutation', async () => {
  const support = pos(2, 1);
  const northAdj = pos(2, 0);
  const westAdj = pos(1, 1);
  const upAdj = { x: 2, y: 65, z: 1 };
  await world.setBlocks([{ pos: support, block_id: 'minecraft:dirt' }]);
  await world.setCompanionInventory({ items: [{ slot: 0, item_id: 'minecraft:cobblestone', count: 2 }] });
  await call('protection', { action: 'set_zone', name: 'prot_face', min: westAdj, max: westAdj });

  const noBudget = await settle(await call('plan_submit', {
    request_id: 'r5-no-budget-' + ++seq,
    budget: { max_steps: 4, max_ticks: 200, break_budget: 0, place_budget: 0 },
    steps: [
      { id: 's0', type: 'select_hotbar', hotbar_slot: 0 },
      { id: 'u0', type: 'use_block', pos: support, face: 'north', hand: 'main_hand' },
    ],
  }));
  assert.equal(noBudget.pause_reason, 'budget_exhausted', `noBudget result: ${JSON.stringify(noBudget)}`);
  assert.equal((await world.inspectTruth({ container_positions: [northAdj] })).containers[posKey(northAdj)].block_id, 'minecraft:air');

  const protFace = await settle(await call('plan_submit', {
    request_id: 'r5-prot-face-' + ++seq,
    budget: { max_steps: 4, max_ticks: 200, break_budget: 0, place_budget: 1 },
    steps: [
      { id: 's1', type: 'select_hotbar', hotbar_slot: 0 },
      { id: 'u1', type: 'use_block', pos: support, face: 'west', hand: 'main_hand' },
    ],
  }));
  assert.equal(protFace.pause_reason, 'protection_denied', `protFace result: ${JSON.stringify(protFace)}`);
  assert.equal((await world.inspectTruth({ container_positions: [westAdj] })).containers[posKey(westAdj)].block_id, 'minecraft:air');

  // Budget=1 allows first USE_BLOCK placement side-effect and blocks the second (proving markPlaceBudgetCounted counts USE_BLOCK)
  const oneBudget = await settle(await call('plan_submit', {
    request_id: 'r5-one-budget-' + ++seq,
    budget: { max_steps: 6, max_ticks: 200, break_budget: 0, place_budget: 1 },
    steps: [
      { id: 's2', type: 'select_hotbar', hotbar_slot: 0 },
      { id: 'u2', type: 'use_block', pos: support, face: 'north', hand: 'main_hand' },
      { id: 'u3', type: 'use_block', pos: support, face: 'up', hand: 'main_hand' },
    ],
  }));
  assert.equal(oneBudget.pause_reason, 'budget_exhausted', `Expected second use_block placement to exhaust budget: ${JSON.stringify(oneBudget)}`);
  const truth = await world.inspectTruth({ container_positions: [northAdj, upAdj] });
  assert.equal(truth.containers[posKey(northAdj)].block_id, 'minecraft:cobblestone');
  assert.equal(truth.containers[posKey(upAdj)].block_id, 'minecraft:air');
});

test('R6: MCP plan_submit rejects same request_id conflicts across slot, entity_type, and allow_partial', async () => {
  await openBox();
  const rSlot = 'r6-slot-' + ++seq;
  assert.equal((await call('plan_submit', {
    request_id: rSlot,
    steps: [{ id: 'c', type: 'menu_click', slot_index: 1, button: 0, click_type: 'PICKUP' }],
  })).ok, true);
  const slotConflict = await client.callToolRaw('plan_submit', {
    request_id: rSlot,
    steps: [{ id: 'c', type: 'menu_click', slot_index: 2, button: 0, click_type: 'PICKUP' }],
  });
  assert.equal(slotConflict.payload.ok, false);
  assert.equal(slotConflict.payload.error_code, 'REQUEST_CONFLICT');

  const rEnt = 'r6-ent-' + ++seq;
  assert.equal((await call('plan_submit', {
    request_id: rEnt,
    steps: [{ id: 'a', type: 'attack_entity', entity_type: 'minecraft:cow' }],
  })).ok, true);
  const entConflict = await client.callToolRaw('plan_submit', {
    request_id: rEnt,
    steps: [{ id: 'a', type: 'attack_entity', entity_type: 'minecraft:pig' }],
  });
  assert.equal(entConflict.payload.ok, false);
  assert.equal(entConflict.payload.error_code, 'REQUEST_CONFLICT');

  const rPart = 'r6-part-' + ++seq;
  const pFirst = await call('plan_submit', {
    request_id: rPart,
    steps: [transfer('take', 1)],
  });
  assert.equal((await settle(pFirst)).status, 'completed');
  const pSameTrue = await call('plan_submit', {
    request_id: rPart,
    steps: [{ ...transfer('take', 1), allow_partial: true }],
  });
  assert.equal(pSameTrue.deduplicated, true);
  assert.equal(pSameTrue.job_id, pFirst.job_id);
  const partConflict = await client.callToolRaw('plan_submit', {
    request_id: rPart,
    steps: [{ ...transfer('take', 1), allow_partial: false }],
  });
  assert.equal(partConflict.payload.ok, false);
  assert.equal(partConflict.payload.error_code, 'REQUEST_CONFLICT');
});

test('R7: item_tag transfer_item and deliver_to_owner succeed without item_id across mixed and empty chests', async () => {
  const mixed = pos(2, 0);
  const empty = pos(0, 2);
  await world.setBlocks([
    {
      pos: mixed,
      block_id: 'minecraft:chest',
      items: [
        { slot: 0, item_id: 'minecraft:oak_log', count: 2 },
        { slot: 1, item_id: 'minecraft:spruce_log', count: 3 },
        { slot: 2, item_id: 'minecraft:stone', count: 4 },
      ],
    },
    { pos: empty, block_id: 'minecraft:chest', items: [] },
  ]);

  const takeLogs = await settle(await submit([
    { id: 'om', type: 'open_container', pos: mixed },
    { id: 'tl', type: 'transfer_item', direction: 'take', pos: mixed, item_tag: 'minecraft:logs', count: 4 },
    { id: 'cm', type: 'close_container' },
  ]));
  assert.equal(takeLogs.status, 'completed', `tag take failed: ${JSON.stringify(takeLogs)}`);
  assert.equal(takeLogs.receipt.taken_count, 4);
  let t = await world.inspectTruth({ check_companion: true, container_positions: [mixed] });
  const mixedItems = t.containers[posKey(mixed)].items;
  assert.equal(countItem(mixedItems, 'minecraft:stone'), 4);
  assert.equal(countItem(mixedItems, 'minecraft:oak_log') + countItem(mixedItems, 'minecraft:spruce_log'), 1);

  const deliverLogs = await settle(await submit([
    { id: 'dl', type: 'deliver_to_owner', item_tag: 'minecraft:logs', count: 4 },
  ]));
  assert.equal(deliverLogs.status, 'completed', `tag deliver failed: ${JSON.stringify(deliverLogs)}`);
  assert.equal(deliverLogs.receipt.delivered_count, 4);
  t = await world.inspectTruth({ player_uuids: [owner], check_companion: true });
  const ownerInv = t.players[owner].inventory;
  assert.equal(countItem(ownerInv, 'minecraft:oak_log') + countItem(ownerInv, 'minecraft:spruce_log'), 4);
  assert.equal(countItem(t.companion.inventory, 'minecraft:oak_log') + countItem(t.companion.inventory, 'minecraft:spruce_log'), 0);

  const emptyPartial = await settle(await submit([
    { id: 'oe', type: 'open_container', pos: empty },
    { id: 'te', type: 'transfer_item', direction: 'take', pos: empty, item_tag: 'minecraft:logs', count: 1 },
  ]));
  assert.equal(emptyPartial.status, 'completed', `empty tag default partial failed: ${JSON.stringify(emptyPartial)}`);
  assert.equal(emptyPartial.receipt.taken_count, 0);

  const emptyStrict = await settle(await submit([
    { id: 'te-strict', type: 'transfer_item', direction: 'take', pos: empty, item_tag: 'minecraft:logs', count: 1, shortage_policy: 'require_full' },
  ]));
  assert.equal(emptyStrict.pause_reason, 'insufficient_stock', `empty tag require_full result: ${JSON.stringify(emptyStrict)}`);
});

test('R8: reserved sole iron ingot cannot be dropped by interleaved job B; source_restricted require_full refuses partial', async () => {
  await world.setBlocks([box(chest, 1)]);
  await world.setCompanionInventory({ items: [{ slot: 0, item_id: iron, count: 1 }] });

  const jobA = await submit([
    { id: 'wa', type: 'wait', ticks: 40, allow_interleave: true },
    { id: 'da', type: 'deliver_to_owner', item_id: iron, count: 1 },
  ]);
  await waitUntil(async () => (await query(jobA)).status === 'waiting', { label: 'jobA reserving sole iron ingot' });

  const jobB = await submit([{ id: 'db', type: 'drop_item', item_id: iron, count: 1 }]);
  const aRes = await settle(jobA);
  const bRes = await settle(jobB);
  assert.equal(aRes.status, 'completed');
  assert.equal(aRes.receipt.delivered_count, 1);
  assert.equal(bRes.receipt.dropped_count, 0, 'Job B must not drop the iron ingot reserved by job A');
  const truth = await world.inspectTruth({ player_uuids: [owner], check_companion: true });
  assert.equal(countItem(truth.players[owner].inventory, iron), 1);

  const partialDenied = await settle(await submit([
    { id: 'oc', type: 'open_container', pos: chest },
    { id: 'sr', type: 'transfer_item', direction: 'take', pos: chest, item_id: iron, count: 2, source_restricted: true, shortage_policy: 'require_full' },
  ]));
  assert.equal(partialDenied.pause_reason, 'insufficient_stock', `partialDenied result: ${JSON.stringify(partialDenied)}`);
  assert.equal(countItem((await world.inspectTruth({ container_positions: [chest] })).containers[posKey(chest)].items, iron), 1, `partialDenied mutated chest: ${JSON.stringify(partialDenied.receipt)}`);
});

test('R9: strict smelt (allow_partial=false) 1/1 reports 1/1 and matches chest/inventory/furnace counts', async () => {
  const furnace = pos(2, 0);
  const ctrlChest = pos(-2, 0);
  await world.setBlocks([
    { pos: furnace, block_id: 'minecraft:furnace', facing: 'south' },
    box(ctrlChest, 3),
  ]);
  await world.setCompanionInventory({
    items: [
      { slot: 0, item_id: 'minecraft:raw_iron', count: 1 },
      { slot: 1, item_id: 'minecraft:coal', count: 1 },
    ],
  });
  const res = await settle(await call('plan_submit', {
    request_id: 'r9-strict-smelt-' + ++seq,
    budget: { max_steps: 10, max_ticks: 600, break_budget: 0, place_budget: 0 },
    steps: [
      { id: 'sm', type: 'smelt', item_id: iron, fuel_item_id: 'minecraft:coal', count: 1, allow_partial: false, pos: furnace, max_wait_ticks: 400 },
      { id: 'cf', type: 'close_container' },
    ],
  }));
  assert.equal(res.status, 'completed', `strict smelt failed: ${JSON.stringify(res)}`);
  assert.equal(res.receipt.effects, 'confirmed');
  assert.equal(res.receipt.deficit_count, 0);
  assert.ok(
    res.receipt.operations.some(op => op.kind === 'smelt_collect' && op.effects === 'confirmed' && op.requested_count === 1),
    `Expected confirmed smelt_collect 1/1 op, got ${JSON.stringify(res.receipt.operations)}`
  );
  const truth = await world.inspectTruth({ check_companion: true, container_positions: [furnace, ctrlChest] });
  assert.equal(countItem(truth.companion.inventory, iron), 1);
  assert.equal(countItem(truth.companion.inventory, 'minecraft:raw_iron'), 0);
  assert.equal(countItem(truth.companion.inventory, 'minecraft:coal'), 0);
  assert.equal(truth.containers[posKey(furnace)].items.length, 0);
  assert.equal(countItem(truth.containers[posKey(ctrlChest)].items, iron), 3);
});

test('R10: MCP 2-step plan resolves transfer_item pos from s0.pos without hand-filled outputs', async () => {
  await world.setBlocks([box(chest, 5)]);
  const res = await settle(await submit([
    { id: 's0', type: 'open_container', pos: chest },
    { id: 's1', type: 'transfer_item', direction: 'take', item_id: iron, count: 2, from_step_ref: 's0.pos' },
  ]));
  assert.equal(res.status, 'completed', `from_step_ref plan failed: ${JSON.stringify(res)}`);
  assert.equal(res.receipt.taken_count, 2);
  assert.deepEqual(await stock(), [3, 2]);
});

test('F1: using a lever cannot reassign a revoked chest menu or allow taking its items', async () => {
  const lever = pos(2), source = pos(2, 2);
  await world.setBlocks([box(source, 12),
    { pos: lever, block_id: 'minecraft:lever', face: 'floor', facing: 'north', powered: false }]);
  assert.equal((await settle(await submit([{ id: 'open', type: 'open_container', pos: source }]))).status, 'completed');
  const menu = async () => (await call('observe', { scope: 'menu' })).menu;
  const gen = (await menu()).menu_generation;
  await call('protection', { action: 'set_private_chest', pos: source });
  assert.equal((await menu()).slots.length, 0);
  const toggle = await settle(await submit([{ id: 'toggle', type: 'use_block', pos: lever, face: 'up' }]));
  assert.equal(toggle.status, 'completed');
  const masked = await menu();
  const click = await settle(await submit([{
    id: 'take', type: 'menu_click', slot_index: 0, click_type: 'QUICK_MOVE', expected_menu_gen: gen,
  }]));
  const truth = await world.inspectTruth({ check_companion: true, container_positions: [source] });
  assert.deepEqual([masked.slots.length, countItem(truth.containers[posKey(source)].items, iron),
    countItem(truth.companion.inventory, iron)], [0, 12, 0]);
  assert.notEqual(click.status, 'completed');
  assert.equal(click.receipt.operations.length, 0);
});

test('F2: restart keeps both placement cells blocked until inventory and both positions are verified', async () => {
  const support = pos(2, 1), landing = pos(2, 0);
  await world.setBlocks([{ pos: support, block_id: 'minecraft:dirt' }]);
  await world.setCompanionInventory({ items: [{ slot: 0, item_id: 'minecraft:cobblestone', count: 2 }] });
  await world.packetFault({ mode: 'hold', match: 'block_update' });
  const job = await call('plan_submit', {
    request_id: 'held-placement-' + ++seq,
    budget: { max_steps: 4, max_ticks: 200, place_budget: 1 },
    steps: [{ id: 'select', type: 'select_hotbar', hotbar_slot: 0 },
      { id: 'place', type: 'use_block', pos: support, face: 'north' }],
  });
  assert.equal((await settle(job)).pause_reason, 'unknown_effects');
  const dir = server.workDir;
  await shutdown(false);
  await boot(dir);
  await call('companion_join');
  const pending = async () => (await status()).unresolved_ops.filter(op => op.job_id === job.job_id);
  assert.equal((await pending()).length, 1);
  await call('observe', { scope: 'inventory' });
  assert.equal((await pending()).length, 1);
  await call('observe', { scope: 'container', block_pos: support });
  assert.equal((await pending()).length, 1);
  await call('observe', { scope: 'container', block_pos: landing });
  assert.equal((await pending()).length, 0);
  const truth = await world.inspectTruth({ check_companion: true, container_positions: [landing] });
  assert.equal(truth.containers[posKey(landing)].block_id, 'minecraft:cobblestone');
  assert.equal(countItem(truth.companion.inventory, 'minecraft:cobblestone'), 1);
});

test('F3: a preempting placement cannot spend the only block reserved for delivery', async () => {
  const item = 'minecraft:cobblestone', dest = pos(2, 1);
  await world.setCompanionInventory({ items: [{ slot: 0, item_id: item, count: 1 }] });
  const main = await submit([pause(50), { id: 'give', type: 'deliver_to_owner', item_id: item, count: 1 }]);
  await waitUntil(async () => (await query(main)).status === 'waiting');
  const placement = await call('plan_submit', {
    request_id: 'preempt-place-' + ++seq, priority: 'preempt',
    budget: { max_steps: 8, max_ticks: 200, break_budget: 0, place_budget: 1 },
    steps: [{ id: 'select', type: 'select_hotbar', hotbar_slot: 0 },
      { id: 'place', type: 'place_block', pos: dest, face: 'up', hand: 'main_hand' }],
  });
  const other = await settle(placement);
  assert.notEqual((await query(main)).status, 'completed');
  const result = await settle(main);
  const truth = await world.inspectTruth({ check_companion: true, container_positions: [dest], player_uuids: [owner] });
  assert.equal(other.pause_reason, 'insufficient_stock');
  assert.equal(other.receipt.operations.length, 0);
  assert.equal(truth.containers[posKey(dest)].block_id, 'minecraft:air');
  assert.equal(result.receipt.delivered_count, 1);
  assert.equal(countItem(truth.players[owner].inventory, item), 1);
});

test('F4: a mixed-tag count reference includes every confirmed transfer allocation', async () => {
  const logs = 'minecraft:logs', oak = 'minecraft:oak_log', spruce = 'minecraft:spruce_log';
  await world.setBlocks([{ pos: chest, block_id: 'minecraft:chest', items: [
    { slot: 0, item_id: oak, count: 2 }, { slot: 1, item_id: spruce, count: 3 },
  ] }]);
  const q = await settle(await submit([
    { id: 'open', type: 'open_container', pos: chest },
    { id: 'take', type: 'transfer_item', direction: 'take', pos: chest, item_tag: logs, count: 4 },
    { id: 'deliver', type: 'deliver_to_owner', item_tag: logs, from_step_ref: 'take.count' },
  ]));
  const truth = await world.inspectTruth({ check_companion: true, player_uuids: [owner] });
  const count = items => countItem(items, oak) + countItem(items, spruce);
  assert.deepEqual([q.status, q.receipt.taken_count, q.receipt.delivered_count,
    count(truth.players[owner].inventory), count(truth.companion.inventory)], ['completed', 4, 4, 4, 0]);
});

test('F5: late smelt_load resumes cooking once and requires a confirmed collection', async t => {
  const furnace = pos(2);
  await world.setBlocks([{ pos: furnace, block_id: 'minecraft:furnace', facing: 'south' }]);
  await world.setCompanionInventory({ items: [
    { slot: 0, item_id: 'minecraft:raw_iron', count: 1 }, { slot: 1, item_id: 'minecraft:coal', count: 1 },
  ] });
  assert.equal((await settle(await submit([{ id: 'open', type: 'open_container', pos: furnace }]))).status, 'completed');
  await world.packetFault({ mode: 'hold', match: 'container_sync' });
  t.after(() => world.packetFault({ mode: 'normal' }));
  const job = await submit([{
    id: 'sm', type: 'smelt', item_id: iron, fuel_item_id: 'minecraft:coal', count: 1,
    allow_partial: false, pos: furnace, max_wait_ticks: 400,
  }]);
  assert.equal((await settle(job)).pause_reason, 'unknown_effects');
  await world.packetFault({ mode: 'release', duplicate_count: 2 });
  await waitUntil(async () => (await query(job)).status !== 'paused', { timeoutMs: 4500 });
  const result = await settle(job);
  const truth = await world.inspectTruth({ check_companion: true, container_positions: [furnace] });
  assert.equal(result.status, 'completed');
  assert.equal(countItem(truth.companion.inventory, iron), 1);
  assert.deepEqual(result.receipt.operations.map(op => [op.kind, op.effects]),
    [['smelt_load', 'confirmed'], ['smelt_collect', 'confirmed']]);
});

test('F6: inherited count and explicit one conflict under the same request id', async () => {
  await world.setBlocks([box(chest, 9)]);
  const plan = (id, explicit) => ({ request_id: id, steps: [
    { id: 'take', type: 'transfer_item', direction: 'take', item_id: iron, pos: chest, count: 3 },
    { id: 'give', type: 'deliver_to_owner', item_id: iron, from_step_ref: 'take', ...(explicit ? { count: 1 } : {}) },
  ] });
  const key = 'inherit-' + ++seq;
  const inherited = await settle(await call('plan_submit', plan(key, false)));
  const changed = (await client.callToolRaw('plan_submit', plan(key, true))).payload;
  const explicit = await settle(await call('plan_submit', plan('explicit-' + ++seq, true)));
  assert.equal(inherited.receipt.delivered_count, 3);
  assert.equal(explicit.receipt.delivered_count, 1);
  assert.equal(changed.error_code, 'REQUEST_CONFLICT');
});

for (const modify of [false, true]) {
  test('F7: detour exhausts its original budget ' + (modify ? 'after plan_modify' : 'without edits'), async () => {
    const cursor = (await call('get_events', { after: 0 })).cursor;
    const id = 'budget-' + ++seq;
    const job = await submit([{
      id: 'suggest', type: 'propose_opportunistic', proposal_id: id, text: 'Wait nearby',
      max_wait_ticks: 200, detour_budget_ticks: 30, body_steps: [{ id: 'long', type: 'wait', ticks: 120 }],
    }, pause(40), { id: 'end', type: 'say', text: 'done' }]);
    await waitUntil(async () => (await query(job)).status === 'waiting');
    await ownerSays('approve:' + id);
    const events = async () => (await call('get_events', { after: cursor })).events.filter(e => e.proposal_id === id);
    await waitUntil(async () => (await events()).some(e => e.type === 'opportunistic_detour_started')
      && (await query(job)).status === 'waiting', { timeoutMs: 6000 });
    if (modify) {
      const changed = await call('plan_modify', {
        job_id: job.job_id, expected_rev: (await query(job)).plan_rev,
        tail_steps: [{ id: 'newend', type: 'say', text: 'changed' }],
      });
      assert.equal(changed.ok, true);
    }
    assert.equal((await settle(job)).status, 'completed');
    assert.equal((await events()).filter(e => e.type === 'opportunistic_detour_budget_exhausted').length, 1);
  });
}

test('F8: two confirmed PICKUP clicks in one job can move a stack through the cursor', async () => {
  await openBox();
  const gen = (await call('observe', { scope: 'menu' })).menu.menu_generation;
  const click = slot => ({ id: 'pick' + slot, type: 'menu_click', slot_index: slot,
    button: 0, click_type: 'PICKUP', expected_menu_gen: gen });
  const job = await call('plan_submit', { request_id: 'cursor-' + ++seq,
    budget: { max_steps: 8, max_ticks: 30 }, steps: [click(0), click(1)] });
  const result = await waitForJobSettled(client, { job_id: job.job_id }, { timeoutMs: 4500 });
  const end = (await call('observe', { scope: 'menu' })).menu;
  assert.equal(result.status, 'completed');
  assert.equal(result.receipt.operations.filter(op => op.effects === 'confirmed').length, 2);
  assert.equal(end.carried ?? null, null);
  assert.equal(end.slots[0].item, null);
  assert.equal(end.slots[1].item.count, 12);
});

test('F8: delayed cursor proof resumes only the second click without replaying the first', async t => {
  await openBox();
  const gen = (await call('observe', { scope: 'menu' })).menu.menu_generation;
  const click = slot => ({ id: 'pick' + slot, type: 'menu_click', slot_index: slot,
    click_type: 'PICKUP', expected_menu_gen: gen });
  await world.packetFault({ mode: 'hold', match: 'container_sync' });
  t.after(() => world.packetFault({ mode: 'normal' }));
  const job = await submit([click(0), click(1)]);
  assert.equal((await settle(job)).pause_reason, 'unknown_effects');
  await world.packetFault({ mode: 'release', duplicate_count: 2 });
  await waitUntil(async () => (await query(job)).status === 'completed', { timeoutMs: 4500 });
  const result = await query(job);
  assert.equal(result.receipt.operations.length, 2);
  const end = (await call('observe', { scope: 'menu' })).menu;
  assert.equal(end.carried ?? null, null);
  assert.equal(end.slots[0].item, null);
  assert.equal(end.slots[1].item.count, 12);
});

test('F4: delayed first allocation resumes the remaining tag transfer exactly once', async t => {
  const logs = 'minecraft:logs', oak = 'minecraft:oak_log', spruce = 'minecraft:spruce_log';
  await world.setBlocks([{ pos: chest, block_id: 'minecraft:chest', items: [
    { slot: 0, item_id: oak, count: 2 }, { slot: 1, item_id: spruce, count: 3 },
  ] }]);
  assert.equal((await settle(await submit([{ id: 'open', type: 'open_container', pos: chest }]))).status, 'completed');
  await world.packetFault({ mode: 'hold', match: 'container_sync' });
  t.after(() => world.packetFault({ mode: 'normal' }));
  const job = await submit([
    { id: 'take', type: 'transfer_item', direction: 'take', pos: chest, item_tag: logs, count: 4, allow_partial: false },
    { id: 'deliver', type: 'deliver_to_owner', item_tag: logs, from_step_ref: 'take.count' },
  ]);
  assert.equal((await settle(job)).pause_reason, 'unknown_effects');
  await world.packetFault({ mode: 'release', duplicate_count: 2 });
  await waitUntil(async () => (await query(job)).pause_reason !== 'unknown_effects', { timeoutMs: 4500 });
  const result = await settle(job);
  assert.equal(result.status, 'completed', result.detail);
  assert.equal(result.receipt.taken_count, 4);
  assert.equal(result.receipt.delivered_count, 4);
  const truth = await world.inspectTruth({ player_uuids: [owner], container_positions: [chest] });
  assert.equal(countItem(truth.players[owner].inventory, oak), 2);
  assert.equal(countItem(truth.players[owner].inventory, spruce), 2);
  assert.equal(countItem(truth.containers[posKey(chest)].items, spruce), 1);
});

test('W-A1: unresolved lever op queues same-target J2 with queued_reason and blocking_ops without locking independent J3', async t => {
  const lever = pos(2, 0);
  const chestB = pos(0, 2);
  await world.setBlocks([
    { pos: lever, block_id: 'minecraft:lever', face: 'floor', facing: 'north', powered: false },
    box(chestB, 3),
  ]);
  await world.packetFault({ mode: 'hold', match: 'block_update' });
  t.after(() => world.packetFault({ mode: 'normal' }));

  const j1 = await submit([{ id: 'toggle1', type: 'use_block', pos: lever, face: 'up' }]);
  await waitUntil(async () => (await query(j1)).pause_reason === 'unknown_effects',
    { timeoutMs: 7000, label: 'lever toggle J1 entered unknown_effects while block_update held' });
  const j1Paused = await query(j1);
  assert.equal(j1Paused.receipt.operations.length, 1);
  assert.equal(j1Paused.receipt.operations[0].effects, 'unknown');
  const j1OpId = j1Paused.receipt.operations[0].op_id;
  assert.ok(j1OpId, 'Expected non-empty op_id on unresolved J1 operation');
  const afterJ1Truth = await world.inspectTruth({ container_positions: [lever] });
  assert.equal(afterJ1Truth.containers[posKey(lever)].powered, true);

  const j2 = await submit([{ id: 'toggle2', type: 'use_block', pos: lever, face: 'up' }]);
  assert.equal(j2.status, 'queued');
  assert.equal(j2.queued_reason, 'blocked_by_unresolved');
  assert.ok(Array.isArray(j2.blocking_ops) && j2.blocking_ops.includes(j1OpId),
    `Expected blocking_ops to include ${j1OpId}, got ${JSON.stringify(j2.blocking_ops)}`);
  assert.equal(j2.next_action, 'wait_for_evidence');

  const j2Query = await query(j2);
  assert.equal(j2Query.status, 'queued');
  assert.equal(j2Query.queued_reason, 'blocked_by_unresolved');
  assert.ok(Array.isArray(j2Query.blocking_ops) && j2Query.blocking_ops.includes(j1OpId),
    `Expected plan_query blocking_ops to include ${j1OpId}, got ${JSON.stringify(j2Query.blocking_ops)}`);
  assert.equal(j2Query.next_action, 'wait_for_evidence');

  const j3 = await submit([
    { id: 'openB', type: 'open_container', pos: chestB },
    transfer('take', 1, chestB),
    { id: 'closeB', type: 'close_container' },
  ]);
  const j3Res = await settle(j3);
  assert.equal(j3Res.status, 'completed', `Independent J3 failed while J2 waited: ${JSON.stringify(j3Res)}`);
  assert.equal(j3Res.receipt.taken_count, 1);

  const midTruth = await world.inspectTruth({ check_companion: true, container_positions: [lever, chestB] });
  const j2Mid = await query(j2);
  const j1Mid = await query(j1);
  assert.equal(midTruth.containers[posKey(lever)].powered, true,
    `J2 must not write to lever A while J1 is unresolved; j1=${JSON.stringify(j1Mid)}; j2=${JSON.stringify(j2Mid)}; status=${JSON.stringify(await status())}`);
  assert.equal(countItem(midTruth.containers[posKey(chestB)].items, iron), 2);
  assert.equal(countItem(midTruth.companion.inventory, iron), 1);
  assert.equal(j2Mid.status, 'queued');
  assert.equal(j2Mid.receipt.operations.length, 0);

  await world.packetFault({ mode: 'release', match: 'block_update', duplicate_count: 1 });
  try {
    await waitUntil(async () => (await query(j1)).status === 'completed',
      { timeoutMs: 5000, label: 'J1 confirmed and completed after block_update release' });
  } catch (err) {
    throw new Error(`${err.message}; j1=${JSON.stringify(await query(j1))}; j2=${JSON.stringify(await query(j2))}; status=${JSON.stringify(await status())}`);
  }
  try {
    await waitUntil(async () => {
      const s = (await query(j2)).status;
      return s === 'completed' || s === 'failed' || s === 'paused' || s === 'blocked';
    }, { timeoutMs: 5000, label: 'J2 settled after J1 confirmation' });
  } catch (err) {
    throw new Error(`${err.message}; j2=${JSON.stringify(await query(j2))}; status=${JSON.stringify(await status())}`);
  }

  const j1Done = await query(j1);
  const j2Done = await query(j2);
  assert.equal(j2Done.status, 'completed', `Expected J2 completed after J1 confirmation, got ${JSON.stringify(j2Done)}; status=${JSON.stringify(await status())}`);
  assert.equal(j1Done.receipt.effects, 'confirmed');
  assert.equal(j1Done.receipt.operations.length, 1);
  assert.equal(j2Done.receipt.effects, 'confirmed');
  assert.equal(j2Done.receipt.operations.length, 1);
  const finalTruth = await world.inspectTruth({ container_positions: [lever] });
  assert.equal(finalTruth.containers[posKey(lever)].powered, false);
});

test('W-A4: observe(inventory) provides self_view_id for safe self SWAP and rejects stale views and legacy closed-chest clicks', async () => {
  const cobble = 'minecraft:cobblestone';
  const planks = 'minecraft:oak_planks';
  const slotItem = (items, slot) => {
    const it = items.find(i => i.slot === slot);
    return it ? { slot: it.slot, item_id: it.item_id, count: it.count } : null;
  };
  await world.setCompanionInventory({
    items: [
      { slot: 9, item_id: cobble, count: 3 },
      { slot: 0, item_id: planks, count: 5 },
    ],
  });

  const obs = await call('observe', { scope: 'inventory' });
  assert.equal(obs.inventory_menu.available, true);
  assert.equal(obs.inventory_menu.menu_origin, 'self');
  const viewId = obs.inventory_menu.self_view_id;
  assert.ok(typeof viewId === 'string' && viewId.length > 0, 'Expected non-empty self_view_id');

  const swap = await settle(await submit([{
    id: 'selfswap', type: 'menu_click', menu_origin: 'self', self_view_id: viewId,
    slot_index: 9, button: 0, click_type: 'SWAP',
  }]));
  assert.equal(swap.status, 'completed', `Self SWAP failed: ${JSON.stringify(swap)}`);
  assert.equal(swap.receipt.effects, 'confirmed');
  assert.equal(swap.receipt.operations.length, 1);

  const afterSwapObs = await call('observe', { scope: 'inventory' });
  assert.equal(afterSwapObs.inventory_menu.carried_empty, true);
  assert.equal(afterSwapObs.inventory_menu.carried, null);
  const afterSwapTruth = await world.inspectTruth({ check_companion: true });
  assert.deepEqual(slotItem(afterSwapTruth.companion.inventory, 9), { slot: 9, item_id: planks, count: 5 });
  assert.deepEqual(slotItem(afterSwapTruth.companion.inventory, 0), { slot: 0, item_id: cobble, count: 3 });

  const stale = await settle(await submit([{
    id: 'staleswap', type: 'menu_click', menu_origin: 'self', self_view_id: viewId,
    slot_index: 9, button: 0, click_type: 'SWAP',
  }]));
  assert.notEqual(stale.status, 'completed', `Stale self_view_id must be rejected: ${JSON.stringify(stale)}`);
  assert.equal(stale.receipt.operations.filter(op => op.effects === 'confirmed').length, 0);
  const afterStaleTruth = await world.inspectTruth({ check_companion: true });
  assert.deepEqual(slotItem(afterStaleTruth.companion.inventory, 9), { slot: 9, item_id: planks, count: 5 });
  assert.deepEqual(slotItem(afterStaleTruth.companion.inventory, 0), { slot: 0, item_id: cobble, count: 3 });

  await openBox();
  assert.equal((await settle(await submit([{ id: 'close', type: 'close_container' }]))).status, 'completed');
  const closedTruth = await world.inspectTruth({ check_companion: true });
  assert.equal(closedTruth.companion.menu_open, false);

  const legacy = await settle(await submit([{
    id: 'legacy', type: 'menu_click', slot_index: 9, button: 0, click_type: 'SWAP',
  }]));
  assert.notEqual(legacy.status, 'completed', `Legacy closed-chest click must be rejected: ${JSON.stringify(legacy)}`);
  assert.equal(legacy.receipt.operations.length, 0);
  const finalTruth = await world.inspectTruth({ check_companion: true, container_positions: [chest] });
  assert.deepEqual(slotItem(finalTruth.companion.inventory, 9), { slot: 9, item_id: planks, count: 5 });
  assert.deepEqual(slotItem(finalTruth.companion.inventory, 0), { slot: 0, item_id: cobble, count: 3 });
  assert.equal(countItem(finalTruth.containers[posKey(chest)].items, iron), 12);
});

test('W-C0: observe(actions), plan_query(summary), and concurrent long-poll admission keep control responsive', async () => {
  const actRes = await call('observe', { scope: 'actions', query: 'break_block' });
  assert.equal(actRes.actions.matched_count, 1);
  const breakMeta = actRes.actions.actions[0];
  assert.equal(breakMeta.type, 'break_block');
  assert.ok(Array.isArray(breakMeta.required_params) && breakMeta.required_params.includes('pos'),
    `Expected break_block required_params to include pos, got ${JSON.stringify(breakMeta.required_params)}`);
  assert.equal(breakMeta.example?.type, 'break_block');

  const lookJob = await submit([
    { id: 'l1', type: 'look_at', pos: pos(2, 0) },
    { id: 'l2', type: 'look_at', pos: pos(0, 2) },
  ]);
  assert.equal((await settle(lookJob)).status, 'completed');
  const summary = await call('plan_query', { job_id: lookJob.job_id, detail: 'summary' });
  assert.equal(summary.detail_mode, 'summary');
  assert.equal(typeof summary.receipt_version, 'number');
  assert.equal(typeof summary.progress?.confirmed, 'number');
  assert.equal(typeof summary.progress?.total, 'number');
  assert.ok(typeof summary.next_action === 'string' && summary.next_action.length > 0);

  const after = (await call('get_events', { after: 0 })).cursor;
  const pollPromises = [0, 1, 2].map(() =>
    call('get_events', { after, wait_s: 3, wait_mode: 'attention' })
  );
  await delay(50);
  const ctrlStart = Date.now();
  const ctrl = await call('observe', { scope: 'actions', query: 'wait' });
  const ctrlMs = Date.now() - ctrlStart;
  assert.equal(ctrl.actions.matched_count, 1);
  assert.equal(ctrl.actions.actions[0].type, 'wait');
  assert.ok(ctrlMs < 1500, `Control observe took ${ctrlMs}ms while long-polls were active (expected < 1500ms)`);

  const polls = await Promise.all(pollPromises);
  assert.ok(polls.some(p => p.long_poll_busy === true),
    `Expected at least one excess poll with long_poll_busy=true, got ${JSON.stringify(polls)}`);
});

test('W-B1: overhead 3-block log is reachable while wall-occluded block is refused with zero mutation', async () => {
  const logPos = { x: 2, y: 67, z: 1 };
  const targetPos = { x: 3, y: 64, z: 0 };
  const wallPositions = [];
  for (let y = 64; y <= 66; y++) {
    for (let z = -1; z <= 1; z++) {
      wallPositions.push({ x: 2, y, z });
    }
  }

  await world.setBlocks([{ pos: logPos, block_id: 'minecraft:oak_log' }]);
  await world.setCompanionInventory({ items: [{ slot: 0, item_id: 'minecraft:iron_axe', count: 1 }] });

  const overheadJob = await call('plan_submit', {
    request_id: 'wb1-overhead-' + ++seq,
    budget: { max_steps: 4, max_ticks: 200, break_budget: 1, place_budget: 0 },
    steps: [
      { id: 'axe', type: 'select_hotbar', hotbar_slot: 0 },
      { id: 'chop', type: 'break_block', pos: logPos },
    ],
  });
  const overheadRes = await settle(overheadJob);
  assert.equal(overheadRes.status, 'completed', `Overhead oak_log should be reachable: ${JSON.stringify(overheadRes)}`);
  assert.equal(overheadRes.receipt.effects, 'confirmed');
  const afterOverhead = await world.inspectTruth({ container_positions: [logPos] });
  assert.equal(afterOverhead.containers[posKey(logPos)].block_id, 'minecraft:air');

  await world.setBlocks([
    ...wallPositions.map(p => ({ pos: p, block_id: 'minecraft:stone' })),
    { pos: targetPos, block_id: 'minecraft:oak_log' },
  ]);
  const occludedJob = await call('plan_submit', {
    request_id: 'wb1-occluded-' + ++seq,
    budget: { max_steps: 4, max_ticks: 200, break_budget: 1, place_budget: 0 },
    steps: [{ id: 'blocked', type: 'break_block', pos: targetPos }],
  });
  const occludedRes = await settle(occludedJob);
  assert.notEqual(occludedRes.status, 'completed', `Wall-occluded block must be refused: ${JSON.stringify(occludedRes)}`);
  assert.equal(occludedRes.receipt.operations.length, 0);

  const afterOccluded = await world.inspectTruth({ container_positions: [targetPos, ...wallPositions] });
  assert.equal(afterOccluded.containers[posKey(targetPos)].block_id, 'minecraft:oak_log');
  for (const wp of wallPositions) {
    assert.equal(afterOccluded.containers[posKey(wp)].block_id, 'minecraft:stone');
  }
});

async function pauseOnInventorySync(t, steps, placeBudget = 0) {
  t.after(() => world.packetFault({ mode: 'normal' }));
  await world.packetFault({ mode: 'hold', match: 'container_sync' });
  const job = await call('plan_submit', {
    request_id: 'delayed-inventory-' + ++seq,
    budget: { max_steps: 8, max_ticks: 600, max_loops: 2, break_budget: 0, place_budget: placeBudget },
    steps,
  });
  const paused = await settle(job);
  assert.equal(paused.pause_reason, 'unknown_effects', JSON.stringify(paused));
  assert.equal(paused.receipt.effects, 'unknown');
  return job;
}

async function releaseInventorySync(job) {
  await world.packetFault({ mode: 'release', match: 'container_sync', duplicate_count: 2 });
  await waitUntil(async () => (await query(job)).status !== 'paused', { timeoutMs: 5000 });
  const result = await settle(job);
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.equal(result.receipt.effects, 'confirmed');
  return result;
}

test('W-receipt: equip_item finishes both hotbar swaps exactly once after a delayed staging click', async t => {
  const item = 'minecraft:iron_pickaxe';
  await world.setCompanionInventory({ items: [{ slot: 1, item_id: item, count: 1 }] });
  const job = await pauseOnInventorySync(t, [{ id: 'equip', type: 'equip_item', item_id: item, hotbar_slot: 3 }]);
  const result = await releaseInventorySync(job);
  assert.deepEqual(result.receipt.operations.map(o => o.kind), ['menu_click', 'menu_click']);
  const { companion } = await world.inspectTruth({ check_companion: true });
  assert.equal(companion.selected_hotbar_slot, 3);
  assert.equal(companion.inventory.find(i => i.item_id === item)?.slot, 3);
  assert.equal(countItem(companion.inventory, item), 1);
});

for (const stop of [false, true]) {
  test('W-receipt: delayed auto_equip before placement ' + (stop ? 'stays stopped after unlock' : 'places once'), async t => {
    const target = pos(2, 1);
    const item = 'minecraft:cobblestone';
    await world.setCompanionInventory({ items: [{ slot: 9, item_id: item, count: 2 }] });
    const job = await pauseOnInventorySync(t, [
      { id: 'build', type: 'place_block', pos: target, face: 'up', item_id: item, auto_equip: true },
    ], 1);
    if (stop) {
      await ownerSays('停');
      assert.equal((await query(job)).status, 'stopped');
      await world.packetFault({ mode: 'release', match: 'container_sync', duplicate_count: 2 });
      await waitUntil(async () => (await query(job)).receipt.effects === 'confirmed');
      await ownerSays('继续');
      await settle(await submit([pause(5)]));
      assert.equal((await query(job)).status, 'stopped');
    } else {
      await releaseInventorySync(job);
    }
    const result = await query(job);
    assert.deepEqual(result.receipt.operations.map(o => o.kind), stop ? ['menu_click'] : ['menu_click', 'place_block']);
    const truth = await world.inspectTruth({ check_companion: true, container_positions: [target] });
    assert.equal(truth.containers[posKey(target)].block_id, stop ? 'minecraft:air' : item);
    assert.equal(countItem(truth.companion.inventory, item), stop ? 2 : 1);
  });
}

test('W-receipt: a delayed inventory craft consumes its ingredients once and only then advances', async t => {
  const material = 'minecraft:oak_planks';
  const product = 'minecraft:crafting_table';
  await world.setCompanionInventory({ items: [{ slot: 0, item_id: material, count: 8 }] });
  const job = await pauseOnInventorySync(t, [
    { id: 'initial', type: 'select_hotbar', hotbar_slot: 0 },
    { id: 'make', type: 'craft', item_id: product, count: 1 },
    { id: 'next', type: 'select_hotbar', hotbar_slot: 4 },
  ]);
  assert.equal((await world.inspectTruth({ check_companion: true })).companion.selected_hotbar_slot, 0);
  const result = await releaseInventorySync(job);
  assert.deepEqual(result.receipt.operations.map(o => o.kind), ['craft']);
  const { companion } = await world.inspectTruth({ check_companion: true });
  assert.equal(companion.selected_hotbar_slot, 4);
  assert.equal(countItem(companion.inventory, material), 4);
  assert.equal(countItem(companion.inventory, product), 1);
});

test('W-receipt: revoking furnace access during cooking ends the step without collecting', async t => {
  const furnace = pos(2);
  await world.setBlocks([{ pos: furnace, block_id: 'minecraft:furnace', facing: 'south' }]);
  await world.setCompanionInventory({ items: [
    { slot: 0, item_id: 'minecraft:raw_iron', count: 1 }, { slot: 1, item_id: 'minecraft:coal', count: 1 },
  ] });
  const job = await submit([{ id: 'smelt', type: 'smelt', item_id: iron,
    fuel_item_id: 'minecraft:coal', count: 1, pos: furnace, max_wait_ticks: 400 }]);
  await waitUntil(async () => (await query(job)).receipt.operations.some(o =>
    o.kind === 'smelt_load' && o.effects === 'confirmed'));
  await call('protection', { action: 'set_zone', name: 'revoked_furnace', min: furnace, max: furnace });
  t.after(() => call('protection', { action: 'remove_zone', name: 'revoked_furnace' }));
  const result = await settle(job);
  assert.equal(result.pause_reason, 'protection_denied', JSON.stringify(result));
  assert.deepEqual(result.receipt.operations.map(o => o.kind), ['smelt_load']);
  assert.equal(countItem((await world.inspectTruth({ check_companion: true })).companion.inventory, iron), 0);
});

test('W-place: a dispatched but rejected placement cannot be refunded as an unissued action', async () => {
  const item = 'minecraft:sugar_cane';
  const target = pos(2);
  // The ray reaches a legal face, but vanilla will not plant sugar cane on stone.
  await world.setBlocks([{ pos: { ...target, y: 63 }, block_id: 'minecraft:stone' }]);
  await world.setCompanionInventory({ items: [{ slot: 0, item_id: item, count: 2 }] });
  const job = await call('plan_submit', {
    request_id: 'rejected-place-' + ++seq,
    budget: { max_steps: 8, max_ticks: 400, break_budget: 0, place_budget: 1 },
    steps: [
      { id: 'hold-cane', type: 'select_hotbar', hotbar_slot: 0 },
      { id: 'plant', type: 'place_block', pos: target, face: 'up', item_id: item },
      { id: 'next', type: 'place_block', pos: pos(2, 1), face: 'up', item_id: item },
    ],
  });
  const result = await settle(job);
  assert.equal(result.pause_reason, 'unknown_effects', JSON.stringify(result));
  assert.deepEqual(result.receipt.operations.map(o => [o.kind, o.effects]), [['place_block', 'unknown']]);
  const truth = await world.inspectTruth({ check_companion: true, container_positions: [target, pos(2, 1)] });
  assert.equal(countItem(truth.companion.inventory, item), 2);
  assert.equal(truth.containers[posKey(target)].block_id, 'minecraft:air');
  assert.equal(truth.containers[posKey(pos(2, 1))].block_id, 'minecraft:air');
});

test('W-C2: harvest_blocks fells bounded oak logs with auto_equip while preserving adjacent house logs and honoring break_budget', async t => {
  const treeLogs = [
    { x: 2, y: 64, z: 1 },
    { x: 2, y: 65, z: 1 },
    { x: 2, y: 66, z: 1 },
    { x: 2, y: 67, z: 1 },
  ];
  const houseLog = { x: 7, y: 64, z: 1 }; // outside radius 3 from (2,65,1)
  const protectedLog = { x: 2, y: 64, z: 2 }; // inside radius 3, protected

  await world.setBlocks([
    ...treeLogs.map(p => ({ pos: p, block_id: 'minecraft:oak_log' })),
    { pos: houseLog, block_id: 'minecraft:oak_log' },
    { pos: protectedLog, block_id: 'minecraft:oak_log' },
  ]);
  await call('protection', { action: 'set_zone', name: 'wc2_protected_log', min: protectedLog, max: protectedLog });
  t.after(() => call('protection', { action: 'remove_zone', name: 'wc2_protected_log' }));
  // Place iron axe in main inventory slot 9 (NOT in hotbar) to exercise A4 self SWAP auto_equip
  await world.setCompanionInventory({ items: [{ slot: 9, item_id: 'minecraft:iron_axe', count: 1 }] });

  const job = await call('plan_submit', {
    request_id: 'wc2-single-tree-' + ++seq,
    goal: '清理指定范围内的橡木原木，保留房屋原木和受保护方块',
    budget: { max_steps: 32, max_ticks: 600, max_loops: 10, break_budget: 4, place_budget: 0 },
    steps: [{
      id: 'logs',
      type: 'harvest_blocks',
      origin: { x: 2, y: 65, z: 1 },
      radius: 3,
      block_ids: ['minecraft:oak_log'],
      order: 'nearest',
      max_blocks: 4,
      auto_approach: true,
      auto_equip: true,
      skip_if_air: true,
    }],
  });
  assert.equal(job.ok, true, `harvest_blocks submit failed: ${JSON.stringify(job)}`);
  const res = await settle(job, { timeoutMs: 30000 });
  assert.equal(res.status, 'completed', `harvest_blocks failed: ${JSON.stringify(res)}`);
  const breakOps = res.receipt.operations.filter(o => o.kind === 'break_block');
  assert.equal(breakOps.length, 4, `Expected exactly 4 break_block ops: ${JSON.stringify(res.receipt)}`);
  assert.equal(breakOps.filter(o => o.effects === 'confirmed').length, 4, `Expected all 4 break_block ops confirmed: ${JSON.stringify(breakOps)}`);
  const swapOps = res.receipt.operations.filter(o => o.kind === 'menu_click');
  assert.ok(swapOps.length >= 1 && swapOps.every(o => o.effects === 'confirmed'), `Expected confirmed self-swap op for iron_axe: ${JSON.stringify(swapOps)}`);

  const truth = await world.inspectTruth({
    check_companion: true,
    container_positions: [...treeLogs, houseLog, protectedLog],
  });
  for (const p of treeLogs) {
    assert.equal(truth.containers[posKey(p)].block_id, 'minecraft:air', `Tree log ${posKey(p)} should be broken`);
  }
  assert.equal(truth.containers[posKey(houseLog)].block_id, 'minecraft:oak_log', 'Adjacent house log outside radius must remain intact');
  assert.equal(truth.containers[posKey(protectedLog)].block_id, 'minecraft:oak_log', 'Protected log inside radius must remain intact');
  const axeSlot = truth.companion.inventory.find(it => it.item_id === 'minecraft:iron_axe');
  assert.ok(axeSlot && axeSlot.slot >= 0 && axeSlot.slot <= 8, `Expected iron_axe swapped into hotbar, got: ${JSON.stringify(truth.companion.inventory)}`);
  const invMenu = (await call('observe', { scope: 'inventory' })).inventory_menu;
  assert.equal(invMenu.carried_empty, true);
});

for (const match of ['block_update', 'container_sync']) {
  test(`W-C2-late: delayed ${match} resumes only the unfinished part of the frozen harvest`, async t => {
    const logs = [pos(2, 1), { x: 2, y: 65, z: 1 }];
    // Inside the scan radius, outside the six neighbors checked for chain mining.
    const addedLater = pos(4, 1);
    await world.setBlocks(logs.map(p => ({ pos: p, block_id: 'minecraft:oak_log' })));
    const swap = match === 'container_sync';
    await world.setCompanionInventory({ items: [{ slot: swap ? 9 : 0, item_id: 'minecraft:iron_axe', count: 1 }] });
    t.after(() => world.packetFault({ mode: 'normal' }));
    await world.packetFault({ mode: 'hold', match });
    const job = await call('plan_submit', {
      request_id: 'late-harvest-' + ++seq,
      budget: { max_steps: 8, max_ticks: 600, max_loops: 2, break_budget: 3, place_budget: 0 },
      steps: [{ id: 'logs', type: 'harvest_blocks', origin: logs[0], radius: 2, max_blocks: 3,
        block_ids: ['minecraft:oak_log'], auto_equip: true }],
    });
    const paused = await settle(job);
    assert.equal(paused.pause_reason, 'unknown_effects', JSON.stringify(paused));
    assert.equal(paused.receipt.operations.filter(o => o.kind === 'break_block').length, swap ? 0 : 1);
    await world.setBlocks([{ pos: addedLater, block_id: 'minecraft:oak_log' }]);
    await world.packetFault({ mode: 'release', match, duplicate_count: 2 });
    await waitUntil(async () => (await query(job)).status !== 'paused', { timeoutMs: 5000 });
    const result = await settle(job);
    assert.equal(result.status, 'completed', JSON.stringify(result));
    const breaks = result.receipt.operations.filter(o => o.kind === 'break_block');
    assert.equal(breaks.length, 2, 'A delayed sub-operation cannot complete the whole harvest');
    assert.ok(breaks.every(o => o.effects === 'confirmed'));
    assert.equal(result.receipt.operations.filter(o => o.kind === 'menu_click').length, swap ? 1 : 0);
    const truth = await world.inspectTruth({ container_positions: [...logs, addedLater] });
    for (const p of logs) assert.equal(truth.containers[posKey(p)].block_id, 'minecraft:air');
    assert.equal(truth.containers[posKey(addedLater)].block_id, 'minecraft:oak_log');
  });
}
