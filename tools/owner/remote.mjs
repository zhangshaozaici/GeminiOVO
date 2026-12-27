import assert from "node:assert/strict";

export async function verifyRemote({ call, probe, check, consoleCmd, sleep }) {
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
}
