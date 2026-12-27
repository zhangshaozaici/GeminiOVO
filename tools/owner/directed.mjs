import assert from "node:assert/strict";

export async function verifyDirected({ call, probe, consoleCmd, check }) {
  const pos = { x: 0, y: -60, z: 2 };
  const item_id = "minecraft:iron_ingot";
  let seq = 0;
  const menu = async () => (await call("observe", { scope: "menu" })).menu;
  const request = step => ({ request_id: "directed-" + ++seq, steps: [{ id: "act", ...step }] });
  const act = async step => {
    const sub = await call("plan_submit", { ...request(step), wait_s: 5 });
    return call("plan_query", { job_id: sub.job_id });
  };
  const clear = async () => {
    await call("stop");
    assert.equal((await act({ type: "close_container" })).status, "completed");
    consoleCmd("clear @a");
    consoleCmd("setblock 0 -60 2 air");
    consoleCmd("kill @e[type=item]");
  };
  const open = async () => {
    await clear();
    consoleCmd("setblock 0 -60 2 minecraft:chest");
    consoleCmd("item replace block 0 -60 2 container.0 with " + item_id + " 3");
    assert.equal((await act({ type: "open_container", pos })).status, "completed");
    return menu();
  };
  consoleCmd("tp @a 0.5 -60 0.5");
  const first = await open();
  assert.equal(first.slots[0].item.item_id, item_id);
  const click = { type: "menu_click", expected_menu_gen: first.menu_generation,
    slot_index: 0, click_type: "PICKUP", confirm_ambiguous: true };
  consoleCmd("item replace block 0 -60 2 container.0 with minecraft:coal 2");
  consoleCmd("item replace block 0 -60 2 container.1 with " + item_id + " 3");
  const before = await probe("count");
  const changed = await menu();
  assert.equal(changed.menu_generation, first.menu_generation);
  assert.equal(changed.slots[0].item.item_id, "minecraft:coal");
  const denied = await act(click);
  assert.deepEqual(await probe("exact"), before);
  assert.notEqual(denied.status, "completed");
  assert.match(denied.detail, /stale|changed/i);
  check(true, "a second observation cannot silently retarget an older index-only click from iron to coal");
  await clear();
}
