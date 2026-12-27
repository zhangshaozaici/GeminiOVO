import assert from "node:assert/strict";
import { rename } from "node:fs/promises";
import path from "node:path";

export async function verifyRemote({ call, probe, check, consoleCmd, sleep, home }) {
  const pos = { x: 0, y: -60, z: 2 };
  const read = fields => call("observe", { scope: "menu_list", source: "remote", compact: true,
    want_delta: true, ...fields });
  const act = async (request_id, step) => {
    const result = await call("plan_submit", { request_id, wait_s: 6, steps: [{ id: "action", ...step }] });
    return call("plan_query", { job_id: result.job_id });
  };
  consoleCmd("tp @a 0.5 -60 0.5");
  consoleCmd("clear @a");
  consoleCmd("item replace entity @a inventory.0 with minecraft:coal 3");
  consoleCmd("setblock 0 -60 2 rftoolsstorage:storage_scanner");
  consoleCmd("setblock 0 -59 2 minecraft:hopper[facing=down]");
  consoleCmd("item replace block 0 -59 2 container.0 with minecraft:iron_ingot 3");
  consoleCmd("setblock 2 -60 2 minecraft:chest");
  const stock = n => consoleCmd("item replace block 2 -60 2 container.0 with minecraft:redstone " + n);
  stock(9);
  for (let i = 0; i < 40 && !(await probe()).machine.length; i++) await sleep(100);
  consoleCmd("setblock 0 -59 2 air");
  consoleCmd("kill @e[type=item]");
  assert.equal((await probe("scan")).found, true);
  const open = { type: "open_container", pos };
  const job = await act("scanner", open);
  assert.equal(job.status, "completed", job.detail);
  const before = await probe();
  assert.equal(before.count, 9);
  assert.match(before.remote[0], /redstone/);
  assert.match(before.menu[0], /^2=.*coal/);
  assert.match(before.machine[0], /^2=.*iron_ingot/);
  const { menu } = await call("observe", { scope: "menu" });
  assert.equal(menu.slots[2].owner_kind, "player");
  assert.equal(menu.slots[2].item.item_id, "minecraft:coal");
  const { container } = await call("observe", { scope: "container", block_pos: pos });
  assert.equal(container.capability_source, "item_handler");
  assert.equal(container.items.find(r => r.slot === 2).item_id, "minecraft:iron_ingot");
  const missing = await read({ query: "redstone" });
  assert.deepEqual(missing.menu_list, { source: "remote", state: "unsupported" });
  assert.deepEqual(await probe(), before);
  stock(8);
  const changed = await probe();
  assert.equal(changed.count, 8);
  assert.deepEqual(changed, { ...before, remote: changed.remote, count: 8 });
  const again = await read({ query: "redstone", base_id: missing.snapshot_id });
  assert.equal(again.mode, "full");
  assert.deepEqual(again.menu_list, missing.menu_list);
  assert.deepEqual(await probe(), changed);
  assert.ok(!(await call("companion_status")).active_job_id);
  assert.deepEqual((await call("plan_query", { job_id: job.job_id })).receipt, job.receipt);
  check(true, "scanner slot 2, handler slot 2 and linked chest are independent, with no authorized remote reader");

  // Only the following test menu opts into the server-side read contract.
  await act("close-scanner", { type: "close_container" });
  stock(9);
  consoleCmd("item replace block 2 -60 2 container.1 with minecraft:torch 4");
  await probe("fixture");
  const fixture = await act("fixture", open);
  assert.equal(fixture.status, "completed", fixture.detail);
  const start = await probe();
  const all = await read();
  const first = await read({ limit: 1 });
  assert.equal(first.menu_list.state, "ready");
  assert.equal(first.menu_list.source, "remote");
  assert.equal(first.menu_list.total, 2);
  assert.equal(first.menu_list.truncated, true);
  assert.equal(first.menu_list.next_offset, 1);
  assert.deepEqual(first.menu_list.operations, []);
  assert.ok(!first.menu_list.control_view_id);
  assert.equal(first.menu_list.rows[0].count, start.count);
  assert.equal(first.menu_list.rows[0].item_id, "minecraft:redstone");
  const second = await read({ limit: 1, offset: first.menu_list.next_offset,
    list_version: first.menu_list.list_version, base_id: first.snapshot_id });
  assert.equal(second.mode, "full");
  assert.equal(second.menu_list.rows[0].item_id, "minecraft:torch");
  assert.equal(second.menu_list.rows[0].count, 4);
  const match = await read({ query: "ToRch", item_filter: "minecraft:torch" });
  assert.deepEqual(match.menu_list.rows, second.menu_list.rows);
  assert.equal(match.menu_list.truncated, false);
  const empty = await read({ query: "diamond" });
  assert.equal(empty.menu_list.total, 0);
  assert.deepEqual(empty.menu_list.rows, []);
  assert.equal(empty.menu_list.truncated, false);
  assert.deepEqual(await probe(), start);
  const measure = result => ({ calls: 1, rows: result.menu_list.rows.length, bytes: Buffer.byteLength(JSON.stringify(result)) });
  check(start.inputs === 0, "trusted remote menu reuses filtered pages and row identity without a control or a click",
    { full: measure(all), filtered: measure(match), inputs: start.inputs });

  stock(8);
  const after = await probe();
  assert.deepEqual(after, { ...start, remote: after.remote, count: 8 });
  const fresh = await read({ limit: 1, base_id: first.snapshot_id });
  assert.equal(fresh.mode, "full");
  assert.equal(fresh.menu_list.menu_generation, first.menu_list.menu_generation);
  assert.equal(fresh.menu_list.rows[0].count, after.count);
  assert.notEqual(fresh.menu_list.list_version, first.menu_list.list_version);
  const stale = await read({ offset: 1, limit: 1, list_version: first.menu_list.list_version });
  assert.equal(stale.menu_list.state, "stale");
  assert.ok(!stale.menu_list.rows && !stale.menu_list.control_view_id);
  assert.deepEqual(await probe(), after);
  check(true, "only remote stock changed from 9 to 8, invalidating the old delta and next page");

  await probe("partial");
  const partial = await read({ limit: 1, base_id: fresh.snapshot_id });
  assert.equal(partial.mode, "full");
  assert.equal(partial.menu_list.state, "partial");
  assert.equal(partial.menu_list.truncated, true);
  assert.deepEqual(partial.menu_list.rows, fresh.menu_list.rows);
  assert.ok(!("total" in partial.menu_list) && !partial.menu_list.next_offset);
  const hidden = await read({ item_filter: "minecraft:torch" });
  assert.equal(hidden.menu_list.state, "partial");
  assert.deepEqual(hidden.menu_list.rows, []);
  assert.ok(!("total" in hidden.menu_list));
  await probe("offline");
  const unknown = await read({ limit: 1, base_id: partial.snapshot_id });
  assert.equal(unknown.mode, "full");
  assert.deepEqual(unknown.menu_list, { source: "remote", state: "unavailable" });
  assert.deepEqual(await probe(), after);
  check(true, "a truncated source cannot establish absence, and a temporary outage hides old rows");

  await probe("ready");
  for (const target of [null, { ...pos, x: 2 }, pos]) {
    const current = await read({ limit: 1 });
    assert.equal(current.menu_list.state, "ready");
    assert.notEqual(current.menu_list.list_version, fresh.menu_list.list_version);
    if (target) await call("protection", { action: "set_private_chest", pos: target });
    else await probe("denied");
    const denied = await probe("stats");
    const masked = await read({ limit: 1, base_id: current.snapshot_id });
    assert.equal(masked.mode, "full");
    assert.deepEqual(masked.menu_list, { source: "remote", state: "unreadable" });
    assert.deepEqual(await probe("stats"), denied);
    if (target) await call("protection", { action: "remove_private_chest", pos: target });
    else await probe("ready");
    const old = await read({ limit: 1, list_version: current.menu_list.list_version });
    assert.equal(old.menu_list.state, "stale");
    assert.ok(!old.menu_list.rows);
  }
  assert.deepEqual(await probe(), after);
  check(true, "denied source, protected backing storage and protected window never invoke the inventory reader");

  const previous = await read({ limit: 1 });
  const reopened = await act("reopen", open);
  assert.equal(reopened.status, "completed", reopened.detail);
  const current = await read({ limit: 1, base_id: previous.snapshot_id });
  assert.equal(current.mode, "full");
  assert.notEqual(current.menu_list.menu_generation, previous.menu_list.menu_generation);
  assert.notEqual(current.menu_list.list_version, previous.menu_list.list_version);
  const live = await probe();
  const bogus = await act("not-a-button", { type: "menu_button", control: "select_row",
    expected_menu_gen: current.menu_list.menu_generation, control_view_id: current.menu_list.list_version,
    row_id: current.menu_list.rows[0].row_id, page: 1 });
  assert.notEqual(bogus.status, "completed");
  assert.deepEqual(bogus.receipt.operations, []);
  assert.deepEqual(await probe(), live);
  await call("stop");
  const transfer = await act("not-a-slot", { type: "transfer_item", pos, direction: "take",
    item_id: current.menu_list.rows[0].item_id, expected_menu_gen: current.menu_list.menu_generation,
    count: 1, allow_partial: false, confirm_ambiguous: true });
  assert.notEqual(transfer.status, "completed");
  assert.deepEqual(await probe(), live);
  await call("stop");
  check(live.inputs === 0, "a reopened window rejects old baselines and a remote row cannot authorize a button or transfer");

  await probe("malformed");
  const malformed = await read({ item_filter: "minecraft:torch" });
  assert.deepEqual(malformed.menu_list, { source: "remote", state: "unavailable" });
  assert.deepEqual(await probe(), live);
  check(true, "a row missing its item identity cannot turn a filter into a false zero");

  await probe("ready");
  const bound = await read();
  assert.equal(bound.menu_list.state, "ready");
  const original = await probe("stats");
  const binding = path.join(home, "binding.json");
  await rename(binding, binding + ".disabled");
  try {
    const revoked = await read({ base_id: bound.snapshot_id }).catch(error => {
      // An already retired session has no access even to a masked observation.
      assert.match(error.message, /^MCP tools\/call HTTP 404$/);
      return null;
    });
    if (revoked) assert.deepEqual(revoked.menu_list, { source: "remote", state: "unreadable" });
    assert.deepEqual(await probe("stats"), original);
  } finally {
    await rename(binding + ".disabled", binding);
  }
  check(true, "removing the synthetic binding prevents the next inventory read");
}
