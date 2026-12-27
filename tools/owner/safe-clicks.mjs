import assert from "node:assert/strict";

export async function verifySafeClicks({ call, consoleCmd, probe, check }) {
  const pos = { x: 0, y: -60, z: 2 };
  const item_id = "minecraft:iron_ingot";
  let sequence = 0;
  const menu = async () => (await call("observe", { scope: "menu" })).menu;
  const act = async step => {
    const { job_id } = await call("plan_submit", { request_id: "safe-click-" + ++sequence, wait_s: 5,
      steps: [{ id: "act", ...step }] });
    return call("plan_query", { job_id });
  };
  const clear = async () => {
    await call("stop");
    assert.equal((await act({ type: "close_container" })).status, "completed");
    consoleCmd("clear @a");
    consoleCmd("setblock 0 -60 2 air");
  };
  const open = async () => {
    await clear();
    consoleCmd("setblock 0 -60 2 chest");
    consoleCmd("item replace block 0 -60 2 container.0 with iron_ingot 3");
    consoleCmd("item replace block 0 -60 2 container.26 with coal 5");
    assert.equal((await act({ type: "open_container", pos })).status, "completed");
  };
  const click = view => ({ type: "menu_click", click_type: "PICKUP", slot_index: 0, confirm_ambiguous: true,
    expected_menu_gen: view.menu_generation, slot_view_id: view.slot_view_id });
  consoleCmd("tp @a 0.5 -60 0.5");
  await open();
  const before = await probe("spill");
  const view = await menu();
  assert.ok(view.slots.every(slot => slot.owner_kind !== "unknown"));
  for (const step of [click(view), { type: "transfer_item", item_id, count: 3, direction: "take",
    source_slot: 0, destination_slot: view.slots.filter(slot => slot.owner_kind === "player")[1].index,
    expected_menu_gen: view.menu_generation, slot_view_id: view.slot_view_id, confirm_ambiguous: true }]) {
    const result = await act(step);
    assert.deepEqual(await probe("pair"), before);
    assert.notEqual(result.status, "completed");
    await call("stop");
  }
  check(true, "a known layout does not authorize a take callback that removes unrelated coal");
  await clear();
}
