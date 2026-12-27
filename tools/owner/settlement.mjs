import assert from "node:assert/strict";

export async function verifySettlement({ call, probe, check, consoleCmd, switchSession, close, launch }) {
  const pos = { x: 0, y: -60, z: 2 };
  const item_id = "minecraft:iron_ingot";
  const act = (request_id, step) => call("plan_submit", { request_id, steps: [{ id: "act", ...step }], wait_s: 5 });
  consoleCmd("tp @a 0.5 -60 0.5");
  consoleCmd("clear @a");
  consoleCmd("setblock 0 -60 2 minecraft:furnace");
  consoleCmd("item replace block 0 -60 2 container.2 with " + item_id + " 33");
  await act("settle-open", { type: "open_container", pos });
  const expected_menu_gen = (await call("observe", { scope: "menu" })).menu.menu_generation;
  assert.deepEqual(await probe("count"), { input: 0, fuel: 0, output: 33, bag: 0, other: 0, cursor: 0, pickups: 0 });
  await probe("residue");
  const move = { type: "transfer_item", pos, direction: "take", item_id, count: 32,
    expected_menu_gen, confirm_ambiguous: true, allow_partial: false };
  const { job_id } = await act("settle-residue", move);
  const result = await call("plan_query", { job_id });
  assert.deepEqual(await probe("exact"), { input: 0, fuel: 0, output: 0, bag: 32, other: 0, cursor: 1, pickups: 1 });
  assert.notEqual(result.status, "completed");
  assert.equal(result.receipt.taken_count, 32);
  assert.equal(result.receipt.deficit_count, 0);
  assert.equal(result.supply.confirmed, 32);
  assert.equal(result.supply.remaining, 0);
  assert.equal(result.supply.cursor_count, 1);
  assert.equal(result.supply.state, "cursor_pending");
  const compare = async full => {
    const job_id = full.job_id;
    const brief = await call("plan_query", { job_id, detail: "brief" });
    const decision = await call("observe", { scope: "decision", job_id, compact: true });
    const wait = await call("get_events", { after: 0, job_id, wait_mode: "attention", wait_s: 0,
      brief_state: true, compact: true });
    for (const view of [full, brief, decision.job, wait.brief_state.job]) {
      assert.equal(view.next_action, "inspect_menu");
      for (const key of ["job_id", "status", "plan_rev", "receipt_version", "supply"]) {
        assert.deepEqual(view[key], full[key], key);
      }
      assert.equal(view.delivery, undefined);
    }
  };
  await compare(result);
  check(true, "one interrupted native pickup credits the 32 stored items separately from the last item on the cursor");
  await act("settle-close", { type: "close_container" });
  const returned = async (original, count) => {
    const updated = await call("plan_query", { job_id: original.job_id });
    assert.equal(updated.status, original.status);
    assert.equal(updated.supply.confirmed, original.supply.confirmed);
    assert.equal(updated.supply.remaining, original.supply.remaining);
    assert.equal(updated.receipt.taken_count, original.receipt.taken_count);
    assert.equal(updated.receipt.deficit_count, original.receipt.deficit_count);
    assert.equal(updated.supply.cursor_count, 0);
    assert.equal(updated.supply.returned_to_inventory, count);
    assert.equal(updated.receipt_version, original.receipt_version + 1);
    await compare(updated);
    return updated;
  };
  assert.deepEqual(await probe("exact"), { input: 0, fuel: 0, output: 0, bag: 33, other: 0, cursor: 0, pickups: 1 });
  const closed = await returned(result, 1);
  const replay = await act("settle-residue", move);
  assert.equal(replay.job_id, job_id);
  assert.equal(replay.brief_state.job.receipt_version, closed.receipt_version);
  assert.equal((await probe("exact")).pickups, 1);
  check(true, "closing returns one extra item to the bag without changing the original receipt quantity");
  for (const action of ["new-cursor", "revoke"]) {
    consoleCmd("clear @a");
    consoleCmd("item replace block 0 -60 2 container.2 with " + item_id + " 33");
    await act("settle-open-" + action, { type: "open_container", pos });
    const expected_menu_gen = (await call("observe", { scope: "menu" })).menu.menu_generation;
    await probe("count");
    await probe("residue");
    const { job_id } = await act("settle-" + action, { ...move, expected_menu_gen });
    const original = await call("plan_query", { job_id });
    assert.equal(original.supply.cursor_count, 1);
    if (action === "new-cursor") {
      for (const id of ["deposit", "pick-again"]) {
        const menu = (await call("observe", { scope: "menu" })).menu;
        assert.equal(menu.menu_generation, expected_menu_gen);
        const placed = await act("manual-" + id, { type: "menu_click", click_type: "PICKUP", slot_index: 4,
          expected_menu_gen, confirm_ambiguous: true });
        assert.equal(placed.status, "completed");
      }
    } else {
      await call("protection", { action: "set_private_chest", pos });
      assert.equal((await call("plan_query", { job_id })).unreadable, true);
    }
    await probe("close");
    if (action === "revoke") await call("protection", { action: "remove_private_chest", pos });
    assert.equal((await probe("exact")).bag, 33);
    const rechecked = await call("plan_query", { job_id });
    assert.equal(rechecked.supply.returned_to_inventory, undefined);
    assert.equal(rechecked.receipt_version, original.receipt_version);
    check(true, action + " prevents attributing a later inventory gain to the original cursor");
  }
  {
    consoleCmd("clear @a");
    consoleCmd("item replace block 0 -60 2 container.2 with " + item_id + " 33");
    await act("settle-disturb-open", { type: "open_container", pos });
    const expected_menu_gen = (await call("observe", { scope: "menu" })).menu.menu_generation;
    await probe("disturb");
    const { job_id } = await act("settle-disturb", { ...move, expected_menu_gen });
    const blocked = await call("plan_query", { job_id });
    assert.deepEqual(await probe("exact"), { input: 0, fuel: 0, output: 16, bag: 0, other: 1, cursor: 17, pickups: 1 });
    assert.equal(blocked.supply.confirmed, 0);
    assert.equal(blocked.supply.cursor_count, 17);
    assert.equal(blocked.supply.remaining, 32);
    await compare(blocked);
    await probe("close");
    assert.deepEqual(await probe("exact"), { input: 0, fuel: 0, output: 16, bag: 17, other: 1, cursor: 0, pickups: 1 });
    await returned(blocked, 17);
    check(true, "between clicks a blocked deposit keeps its observed cursor until a passive close returns it");
  }
  for (const change of ["foreign", "variant", "extra", "retarget", "replaceSource", "replaceOwner"]) {
    consoleCmd("clear @a");
    consoleCmd("item replace block 0 -60 2 container.2 with " + item_id + " 33");
    await act("open-" + change, { type: "open_container", pos });
    const expected_menu_gen = (await call("observe", { scope: "menu" })).menu.menu_generation;
    assert.deepEqual(await probe("count"), { input: 0, fuel: 0, output: 33, bag: 0, other: 0, cursor: 0, pickups: 0 });
    await probe(change);
    const { job_id } = await act("interrupt-" + change, { ...move, expected_menu_gen });
    const rejected = await call("plan_query", { job_id });
    assert.deepEqual(await probe("exact"), { input: 0, fuel: 0, output: 0, bag: 32,
      other: change === "extra" ? 1 : 0, cursor: 1, pickups: 1 });
    assert.notEqual(rejected.status, "completed");
    assert.equal(rejected.receipt.taken_count, 0);
    assert.equal(rejected.receipt.deficit_count, 32);
    assert.equal(rejected.supply.state, "unconfirmed");
    if (!change.startsWith("replace")) assert.equal(rejected.supply.cursor_count, 1);
    await compare(rejected);
    await act("close-" + change, { type: "close_container" });
    assert.equal((await call("plan_query", { job_id })).supply.returned_to_inventory, undefined);
    check(true, change + " does not credit a one-sided bag gain or treat it as owner delivery");
  }
  for (const [phase, bag, cursor, pickups] of [["pausePick", 0, 3, 1], ["pausePlace", 3, 0, 2]]) {
    consoleCmd("clear @a");
    consoleCmd("item replace block 0 -60 2 container.2 with " + item_id + " 5");
    await act("open-" + phase, { type: "open_container", pos });
    const expected_menu_gen = (await call("observe", { scope: "menu" })).menu.menu_generation;
    assert.deepEqual(await probe("count"), { input: 0, fuel: 0, output: 5, bag: 0, other: 0, cursor: 0, pickups: 0 });
    await probe(phase);
    const input = { request_id: "halt-" + phase, steps: [{ id: "move", type: "transfer_item", pos, direction: "take",
      item_id, count: 4, expected_menu_gen, confirm_ambiguous: true, allow_partial: false }] };
    const pending = call("plan_submit", input);
    assert.equal((await probe("checkpoint")).issued, true);
    await call("stop");
    const { job_id } = await pending;
    const stopped = await call("plan_query", { job_id });
    const actual = { input: 0, fuel: 0, output: 2, bag, other: 0, cursor, pickups };
    assert.deepEqual(await probe("exact"), actual);
    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.receipt.taken_count, bag);
    assert.equal(stopped.receipt.deficit_count, 4 - bag);
    assert.equal(stopped.supply.confirmed, bag);
    assert.equal(stopped.supply.remaining, 4 - bag);
    assert.equal(stopped.supply.cursor_count, cursor);
    assert.equal(stopped.supply.state, cursor ? "cursor_pending" : "interrupted");
    await switchSession("handoff-" + phase);
    await compare(stopped);
    assert.equal((await call("plan_submit", input)).job_id, job_id);
    assert.deepEqual(await probe("exact"), actual);
    await act("close-" + phase, { type: "close_container" });
    if (cursor) {
      assert.deepEqual(await probe("exact"), { ...actual, cursor: 0, bag: 3 });
      await returned(stopped, 3);
    }
    check(true, phase + " settles the issued click before stop and replay never spends another input");
  }
  await close();
  await launch();
  assert.deepEqual(await probe("exact"), { input: 0, fuel: 0, output: 2, bag: 3, other: 0, cursor: 0, pickups: 0 });
  assert.equal((await act("settle-after-restart", { type: "wait", ticks: 4 })).status, "completed");
  assert.equal((await probe("exact")).pickups, 0);
  check(!(await call("companion_status")).active_job_id, "a new process preserves the three moved items without resuming the old route");
  consoleCmd("clear @a");
  consoleCmd("setblock 0 -60 2 air");
}
