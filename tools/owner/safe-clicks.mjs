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
  const originalOutput = await probe("doublePickup");
  assert.deepEqual(originalOutput, { source: 3, cursor: 0 });
  const pickup = await act({ ...click(await menu()), button: 1 });
  assert.deepEqual(await probe("measurePickup"), originalOutput);
  assert.notEqual(pickup.status, "completed");
  check(true, "a delegated remove cannot double the requested pickup before returning the stack");
  await open();
  consoleCmd("item replace entity @a inventory.1 with iron_ingot 2");
  const outputState = await probe("sideCall");
  assert.equal((await probe("pair")).destination, 2);
  const sideCall = await act(click(await menu()));
  assert.equal((await probe("pair")).destination, 2);
  assert.deepEqual(await probe("measurePickup"), outputState);
  assert.notEqual(sideCall.status, "completed");
  check(true, "a smelt event cannot authorize a callback that drains another inventory cell");
  await clear();
  consoleCmd("setblock 0 -60 2 crafting_table");
  consoleCmd("item replace entity @a inventory.1 with oak_log");
  assert.equal((await act({ type: "open_container", pos })).status, "completed");
  const table = await menu();
  const log = table.slots.find(s => s.owner_kind === "player" && s.item?.count === 1);
  assert.equal((await act({ ...click(table), slot_index: log.index })).status, "completed");
  await act({ ...click(await menu()), slot_index: 1 });
  const grid = await probe("grid");
  assert.deepEqual(grid, { ingredient: 1, preview: 4, bag: 0, cursor: 0 });
  const preview = await menu();
  for (const step of [click(preview), { type: "transfer_item", item_id: "minecraft:oak_planks", count: 4,
    direction: "take", expected_menu_gen: preview.menu_generation, confirm_ambiguous: true }]) {
    const blocked = await act(step);
    assert.deepEqual(await probe("grid"), grid);
    assert.notEqual(blocked.status, "completed");
  }
  await clear();
  consoleCmd("setblock 0 -60 2 crafting_table");
  consoleCmd("item replace entity @a inventory.1 with oak_planks 8");
  const crafted = await act({ type: "craft", pos, recipe_id: "minecraft:chest", count: 1 });
  assert.equal(crafted.status, "completed", crafted.detail);
  assert.equal((await probe("grid")).bag, 1);
  check(true, "only an explicit craft can turn the grid preview into inventory");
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
  for (const [click_type, button] of [["QUICK_MOVE", 0], ["SWAP", 40]]) {
    if (click_type === "QUICK_MOVE") await probe("redirect");
    await open();
    const current = await menu();
    assert.ok(current.slots.every(slot => slot.owner_kind !== "unknown"));
    const state = await probe("exact");
    const pair = await probe("pair");
    const result = await act({ ...click(current), click_type, button });
    assert.deepEqual(await probe("exact"), state);
    assert.deepEqual(await probe("pair"), pair);
    assert.notEqual(result.status, "completed");
    check(true, click_type + " cannot redirect an observed chest input or reach a hidden offhand");
  }
  await open();
  consoleCmd("item replace entity @a hotbar.2 with coal 2");
  assert.equal((await probe("exact")).other, 2);
  const observed = await menu();
  const swapped = await act({ ...click(observed), click_type: "SWAP", button: 2 });
  assert.equal(swapped.status, "completed", swapped.detail);
  const swappedState = await probe("exact");
  assert.equal(swappedState.bag, 3);
  assert.equal(swappedState.input, 2);
  const oldIndex = await act({ type: "menu_click", click_type: "PICKUP", slot_index: 0,
    expected_menu_gen: observed.menu_generation });
  assert.deepEqual(await probe("exact"), swappedState);
  assert.notEqual(oldIndex.status, "completed");
  check(true, "an authorized number-key swap cannot retarget an old pickup from iron to coal");
  await open();
  consoleCmd("item replace block 0 -60 2 container.0 with iron_ingot{sample:1} 64");
  consoleCmd("item replace block 0 -60 2 container.1 with iron_ingot{sample:2} 50");
  for (let i = 0; i < 34; i++) consoleCmd("item replace entity @a " +
    (i < 9 ? "hotbar." + i : "inventory." + (i - 9)) + " with dirt 64");
  consoleCmd("item replace entity @a inventory.25 with iron_ingot{sample:1} 34");
  assert.deepEqual(await probe("cells"), { chest: 114, first: 64, second: 50, bag: 34, cursor: 0 });
  const mixed = await act({ type: "transfer_item", pos, direction: "take", item_id, count: 80, allow_partial: false,
    expected_menu_gen: (await menu()).menu_generation });
  assert.deepEqual(await probe("cells"), { chest: 34, first: 34, second: 0, bag: 114, cursor: 0 });
  assert.equal(mixed.supply.confirmed, 80);
  assert.equal(mixed.status, "completed", mixed.detail);
  check(true, "strict transfer reserves 30 merge spaces and the only empty cell for the other 50 tagged items");
  await open();
  const ordered = await menu();
  await probe("reorder");
  const reordered = await act(click(ordered));
  assert.equal((await probe("pair")).cursor, 3);
  assert.notEqual(reordered.status, "completed");
  assert.equal(reordered.receipt.operations.at(-1).effects, "unknown");
  assert.equal(reordered.next_action, "inspect_menu");
  check(true, "reordering the same cells during a click invalidates the affected view");
  await clear();
  consoleCmd("setblock 0 -60 2 furnace");
  consoleCmd("item replace block 0 -60 2 container.2 with iron_ingot 33");
  assert.equal((await act({ type: "open_container", pos })).status, "completed");
  const output = await menu();
  await probe("replaceSource");
  const changed = await act({ ...click(output), slot_index: 2 });
  const actual = await probe("exact");
  assert.deepEqual([actual.output, actual.bag, actual.cursor], [0, 32, 1]);
  assert.notEqual(changed.status, "completed");
  assert.equal(changed.receipt.operations.at(-1).effects, "unknown");
  assert.equal(changed.next_action, "inspect_menu");
  assert.equal((await call("plan_query", { job_id: changed.job_id, detail: "brief" })).next_action, "inspect_menu");
  check(true, "a same-window remap during pickup leaves an unconfirmed click to inspect");
  await clear();
  consoleCmd("setblock 0 -60 2 furnace");
  consoleCmd("item replace block 0 -60 2 container.2 with iron_ingot 33");
  consoleCmd("item replace entity @a inventory.1 with iron_ingot 64");
  assert.equal((await act({ type: "open_container", pos })).status, "completed");
  await probe("count");
  await probe("residue");
  const original = await act({ type: "transfer_item", pos, direction: "take", item_id, count: 32,
    allow_partial: false, confirm_ambiguous: true, expected_menu_gen: (await menu()).menu_generation });
  assert.equal(original.supply.cursor_count, 1);
  const holding = await menu();
  const full = holding.slots.find(s => s.owner_kind === "player" && s.item?.count === 64);
  const noOp = await act({ ...click(holding), slot_index: full.index });
  assert.equal(noOp.receipt.operations.at(-1).effects, "none");
  assert.equal((await probe("exact")).cursor, 1);
  await act({ type: "close_container" });
  const returned = await call("plan_query", { job_id: original.job_id });
  assert.equal((await probe("exact")).bag, 97);
  assert.equal(returned.supply.confirmed, 32);
  assert.equal(returned.supply.returned_to_inventory, 1);
  check(true, "an ineffective deposit on a full stack preserves the original cursor return on close");
  for (const op of ["rename", "consume", "renameAndOpen"]) {
    await clear();
    consoleCmd("setblock 0 -60 2 chest");
    consoleCmd("item replace entity @a inventory.1 with iron_ingot 2");
    assert.equal((await probe(op)).renamed, false);
    assert.equal((await probe("pair")).destination, 2);
    const job = await act({ type: "open_container", pos });
    assert.equal((await probe("configuration")).renamed, op !== "consume");
    assert.equal((await probe("pair")).destination, op === "consume" ? 1 : 2);
    assert.equal((await menu()).menu_open, op === "renameAndOpen");
    assert.equal(job.status === "completed", op === "renameAndOpen");
    assert.equal(job.receipt.operations.length, 1);
    const result = job.receipt.operations[0];
    assert.equal(result.effects, "confirmed");
    assert.match(result.detail, op === "consume" ? /inventory_changed/ : /block_entity_changed/);
    assert.doesNotMatch(JSON.stringify(job), /private-probe/);
    check(true, "an opening input records " + op + " separately from window success without exposing private data");
  }
  await clear();
}
