import assert from "node:assert/strict";

export async function verifyDirected({ call, probe, consoleCmd, check, sleep }) {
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
  assert.notEqual(changed.slot_view_id, first.slot_view_id);
  assert.notEqual((await act({ ...click, slot_view_id: first.slot_view_id })).status, "completed");
  assert.deepEqual(await probe("exact"), before);
  const fresh = await act({ ...click, slot_index: 1, slot_view_id: changed.slot_view_id });
  assert.equal(fresh.status, "completed", fresh.detail);
  assert.deepEqual(await probe("exact"), { ...before, fuel: 0, cursor: 3, pickups: 1 });
  assert.equal((await menu()).carried.item_id, item_id);
  check(true, "explicit slot views reject stale requests and permit a newly selected item");

  const move = view => ({ type: "transfer_item", item_id, direction: "take", count: 3, allow_partial: false,
    expected_menu_gen: view.menu_generation, confirm_ambiguous: true, slot_view_id: view.slot_view_id,
    source_slot: view.slots.find(s => s.owner_kind === "container" && s.item?.item_id === item_id).index,
    destination_slot: view.slots.filter(s => s.owner_kind === "player")[1].index });
  await open();
  consoleCmd("item replace block 0 -60 2 container.26 with minecraft:coal 5");
  const start = await probe("decoy");
  const scoped = await menu();
  assert.equal(scoped.slots[26].owner_kind, "unknown");
  assert.deepEqual(start, { source: 3, destination: 0, destinationIron: false, decoy: 5, decoyCoal: true, cursor: 0 });
  for (const input of [
    { type: "transfer_item", item_id, count: 3, expected_menu_gen: scoped.menu_generation, confirm_ambiguous: true },
    ...["QUICK_MOVE", "SWAP", "PICKUP_ALL"].map(click_type => ({ ...click, click_type,
      expected_menu_gen: scoped.menu_generation, slot_view_id: scoped.slot_view_id })),
    { ...move(scoped), destination_slot: 26 }
  ]) {
    const blocked = await act(input);
    assert.equal(blocked.pause_reason, "ambiguous_slot", blocked.detail);
    assert.match(blocked.detail, /ownership/i);
    assert.deepEqual(await probe("pair"), start);
    await call("stop");
  }
  check(true, "explicit confirmation cannot authorize an unknown endpoint or an indeterminate destination");
  await probe("count");
  const result = await act(move(scoped));
  assert.deepEqual(await probe("pair"), { ...start, source: 0, destination: 3, destinationIron: true });
  assert.equal((await probe("exact")).pickups, 2);
  assert.equal(result.status, "completed", result.detail);
  assert.equal(result.receipt.taken_count, 3);
  assert.equal(result.supply.confirmed, 3);
  assert.ok(scoped.slot_view_id);
  check(true, "two scoped native clicks use the selected bag slot and leave the unrelated opaque cell intact");
  const put = await menu();
  const returned = await act({ ...move(scoped), direction: "put", source_slot: move(scoped).destination_slot,
    destination_slot: 0, slot_view_id: put.slot_view_id });
  assert.deepEqual(await probe("pair"), start);
  assert.equal(returned.receipt.put_count, 3);
  assert.equal((await probe("exact")).pickups, 4);
  check(true, "directed deposit uses the selected source and destination in reverse");

  const pair = [0, move(scoped).destination_slot].map((slot_index, i) => ({
    ...click, id: "click" + i, slot_index, expected_menu_gen: scoped.menu_generation
  }));
  const manual = await call("plan_submit", { request_id: "directed-pair", steps: pair, wait_s: 5 });
  const applied = await call("plan_query", { job_id: manual.job_id });
  assert.deepEqual(await probe("pair"), { ...start, source: 0, destination: 3, destinationIron: true });
  assert.equal(applied.status, "completed", applied.detail);
  assert.equal((await probe("exact")).pickups, 6);
  assert.equal(applied.receipt.operations.filter(op => op.kind === "menu_click").length, 2);
  check(true, "an unrelated new slot does not invalidate unchanged targets for two deliberate pickup steps");
  await open();
  consoleCmd("item replace block 0 -60 2 container.26 with minecraft:coal 5");
  await probe("decoy");
  await probe("spill");
  const risky = await menu();
  const initial = await probe("count");
  for (const input of [move(risky), { ...click, expected_menu_gen: risky.menu_generation, slot_view_id: risky.slot_view_id }]) {
    const blocked = await act(input);
    assert.deepEqual(await probe("pair"), start);
    assert.deepEqual(await probe("exact"), initial);
    assert.notEqual(blocked.status, "completed");
    await call("stop");
  }
  check(true, "a custom take callback can affect the opaque cell and cannot acquire scoped pickup rights");
  for (const change of ["count", "variant", "cell"]) {
    await open();
    consoleCmd("item replace block 0 -60 2 container.1 with " + item_id + " 3");
    const old = await menu();
    if (change === "cell") await probe("swapCells");
    else consoleCmd("item replace block 0 -60 2 container.0 with " + item_id + (change === "count" ? " 4" : "{different:1} 3"));
    const state = await probe("count");
    for (const step of [move(old), { ...click, expected_menu_gen: old.menu_generation, slot_view_id: old.slot_view_id }]) {
      assert.notEqual((await act(step)).status, "completed");
      assert.deepEqual(await probe("exact"), state);
    }
    const current = await menu();
    assert.equal(current.menu_generation, old.menu_generation);
    assert.notEqual(current.slot_view_id, old.slot_view_id);
    check(true, "same-window " + change + " change invalidates both observed endpoints before any input");
  }
  {
    const old = await open();
    consoleCmd("item replace block 0 -60 2 container.0 with minecraft:coal 2");
    consoleCmd("item replace block 0 -60 2 container.1 with " + item_id + " 3");
    const auto = await act({ type: "transfer_item", item_id, count: 3, expected_menu_gen: old.menu_generation });
    assert.equal(auto.status, "completed", auto.detail);
    assert.deepEqual(await probe(), { raw: 0, coal: 0, ingots: 3, input: 0, fuel: 2, output: 0, cursor: 0 });
    check(true, "an item-based transfer reselects the matching stack and leaves the replacement alone");
  }
  for (const change of ["close", "reopen", "stop", "revoke"]) {
    const view = await open();
    const input = request(move(view));
    await probe("count");
    const hold = change === "stop" || change === "revoke";
    await probe(hold ? "holdInput" : change + "Input");
    const submitted = call("plan_submit", { ...input, wait_s: hold ? 0 : 5 });
    if (hold) {
      assert.ok((await probe("signal")).issued);
      if (change === "stop") await call("stop");
      else await call("protection", { action: "set_private_chest", pos });
    }
    const { job_id } = await submitted;
    let job = await call("plan_query", { job_id });
    // Revocation may close the menu and return the cursor on the following tick.
    for (let n = 0; n < 40 && !["failed", "paused", "blocked", "completed", "stopped"].includes(job.status); n++) {
      await sleep(50);
      job = await call("plan_query", { job_id });
    }
    const stopped = await probe("exact");
    assert.ok(["failed", "paused", "blocked", "stopped"].includes(job.status), job.status);
    assert.equal(stopped.pickups, 1);
    assert.equal(stopped.input, 0);
    assert.equal(stopped.bag + stopped.cursor, 3);
    assert.equal((await probe("pair")).destination, 0);
    if (change === "stop") {
      assert.equal(job.status, "stopped");
      assert.equal(stopped.cursor, 3);
      assert.equal((await menu()).carried.count, 3);
    }
    if (change === "revoke") {
      const hidden = await menu();
      assert.deepEqual(hidden.slots, []);
      assert.ok(!hidden.slot_view_id && !hidden.carried);
      await call("protection", { action: "remove_private_chest", pos });
    }
    assert.equal((await call("plan_submit", input)).job_id, job_id);
    assert.deepEqual(await probe("exact"), stopped);
    assert.equal((await act({ type: "close_container" })).status, "completed");
    check(true, change + " after the scoped pickup prevents placement, including on replay, and new work starts");
  }
  await clear();
}
