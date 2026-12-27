import assert from "node:assert/strict";

export async function verifyExact({ call, probe, check, consoleCmd }) {
  const pos = { x: 0, y: -60, z: 2 };
  const item_id = "minecraft:iron_ingot";
  let seq = 0;
  const request = step => ({ request_id: "exact-" + ++seq, wait_s: 5, steps: [{ id: "act", ...step }] });
  const act = async input => {
    const job = await call("plan_submit", input);
    return call("plan_query", { job_id: job.job_id });
  };
  consoleCmd("tp @a 0.5 -60 0.5");
  consoleCmd("clear @a");
  consoleCmd("setblock 0 -60 2 minecraft:furnace");
  consoleCmd("item replace block 0 -60 2 container.2 with " + item_id + " 33");
  const before = { chest: 33, first: 0, second: 0, bag: 0, cursor: 0 };
  assert.deepEqual(await probe("cells"), before);
  assert.equal((await act(request({ type: "open_container", pos }))).status, "completed");
  const expected_menu_gen = (await call("observe", { scope: "menu" })).menu.menu_generation;
  const input = request({ type: "transfer_item", pos, direction: "take", item_id, count: 32,
    expected_menu_gen, confirm_ambiguous: true, allow_partial: false });
  const result = await act(input);
  assert.deepEqual(await probe("cells"), { ...before, chest: 1, bag: 32 });
  assert.equal(result.status, "completed", result.detail);
  assert.equal(result.supply.confirmed, 32);
  assert.equal((await act(input)).job_id, result.job_id);
  assert.deepEqual(await probe("cells"), { ...before, chest: 1, bag: 32 });
  check(true, "the remaining ingot stays in the output, including on request replay");
  await call("stop");
  await act(request({ type: "close_container" }));
  consoleCmd("clear @a");
  consoleCmd("setblock 0 -60 2 air");
  consoleCmd("kill @e[type=item]");
}
