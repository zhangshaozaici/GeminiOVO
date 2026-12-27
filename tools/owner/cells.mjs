import assert from "node:assert/strict";

export async function verifyCells({ call, probe, check, consoleCmd }) {
  const pos = { x: 0, y: -60, z: 2 };
  const item_id = "minecraft:iron_ingot";
  let seq = 0;
  const act = async step => {
    const submitted = await call("plan_submit", { request_id: "cells-" + ++seq, wait_s: 5,
      steps: [{ id: "move", ...step }] });
    return call("plan_query", { job_id: submitted.job_id });
  };
  const close = async () => {
    await call("stop");
    assert.equal((await act({ type: "close_container" })).status, "completed");
  };
  const menu = async () => (await call("observe", { scope: "menu" })).menu;
  consoleCmd("tp @a 0.5 -60 0.5");
  consoleCmd("setblock 0 -60 2 minecraft:chest");
  const open = async (first, second = 0, full = false) => {
    consoleCmd("clear @a");
    if (full) {
      for (let i = 0; i < 36; i++) consoleCmd("item replace entity @a " +
        (i < 9 ? "hotbar." + i : "inventory." + (i - 9)) + " with " + (i === 8 ? item_id + " 63" : "minecraft:dirt 64"));
    }
    consoleCmd("item replace block 0 -60 2 container.0 with " + item_id + " " + first);
    consoleCmd("item replace block 0 -60 2 container.1 with " + (second ? item_id + " " + second : "air"));
    const result = await act({ type: "open_container", pos });
    assert.equal(result.status, "completed", result.detail);
    return (await menu()).menu_generation;
  };
  for (const kind of ["source", "destination", "both"]) {
    const full = kind !== "source";
    const first = full ? 2 : 1;
    const expected_menu_gen = await open(first, 0, full);
    const before = { chest: first, bag: full ? 63 : 0, first, second: 0, cursor: 0 };
    assert.deepEqual(await probe(kind), before);
    const related = (await menu()).slots.filter(s => s.alias_of !== undefined).map(s => [s.index, s.alias_of]);
    const source = [1, 0], destination = [62, 2];
    assert.deepEqual(related, kind === "both" ? [source, destination] : [kind === "source" ? source : destination]);
    const take = { type: "transfer_item", direction: "take", pos, item_id, count: 2, expected_menu_gen };
    const denied = await act({ ...take, allow_partial: false });
    assert.deepEqual(await probe("cells"), before, kind + " strict request wrote to a physical cell");
    assert.equal(denied.supply.state, full ? "capacity_short" : "source_short");
    assert.equal(denied.supply.confirmed, 0);
    await call("stop");
    const part = await act({ ...take, allow_partial: true });
    assert.deepEqual(await probe("cells"), { ...before, chest: first - 1, first: first - 1, bag: before.bag + 1 });
    assert.equal(part.status, "completed", part.detail);
    assert.equal(part.supply.confirmed, 1);
    assert.equal(part.supply.remaining, 1);
    assert.equal(part.receipt.taken_count, 1);
    assert.equal(part.receipt.deficit_count, 1);
    check(true, "duplicate " + kind + " views count once before clicks and on settlement");
    await close();
  }
  {
    const expected_menu_gen = await open(1, 1);
    assert.ok((await menu()).slots.every(s => s.alias_of === undefined));
    const taken = await act({ type: "transfer_item", pos, direction: "take", item_id, count: 2,
      expected_menu_gen, allow_partial: false });
    assert.equal(taken.status, "completed", taken.detail);
    assert.equal(taken.supply.confirmed, 2);
    assert.deepEqual(await probe("cells"), { chest: 0, bag: 2, first: 0, second: 0, cursor: 0 });
    check(true, "equal items at separate backing indices remain two sources");
    await close();
  }
  {
    const expected_menu_gen = await open(1, 1);
    const before = { chest: 2, bag: 0, first: 1, second: 1, cursor: 0 };
    assert.deepEqual(await probe("inactive"), before);
    const view = await menu();
    assert.deepEqual(view.slots.slice(0, 2).map(s => [s.active, s.may_pickup]), [[false, false], [true, true]]);
    const scoped = { expected_menu_gen, confirm_ambiguous: true };
    const blocked = await act({ type: "menu_click", slot_index: 0, click_type: "PICKUP", ...scoped });
    assert.notEqual(blocked.status, "completed");
    assert.deepEqual(await probe("cells"), before);
    await call("stop");
    const move = { type: "transfer_item", pos, item_id, count: 1, ...scoped };
    const taken = await act({ ...move, direction: "take" });
    const carried = { chest: 1, bag: 1, first: 1, second: 0, cursor: 0 };
    assert.equal(taken.status, "completed", taken.detail);
    assert.deepEqual(await probe("cells"), carried);
    const bag = (await menu()).slots.find(s => s.owner_kind === "player" && s.item?.item_id === item_id);
    const quick = await act({ type: "menu_click", slot_index: bag.index, click_type: "QUICK_MOVE", ...scoped });
    assert.notEqual(quick.status, "completed");
    assert.deepEqual(await probe("cells"), carried);
    await call("stop");
    const put = await act({ ...move, direction: "put" });
    assert.equal(put.status, "completed", put.detail);
    assert.deepEqual(await probe("cells"), before);
    check(true, "inactive views cannot receive direct clicks or shift moves and are skipped in both directions");
    await close();
  }
  {
    const expected_menu_gen = await open(1);
    consoleCmd("item replace block 0 -60 2 container.0 with air");
    consoleCmd("item replace block 0 -60 2 container.1 with minecraft:coal 3");
    consoleCmd("item replace entity @a hotbar.8 with " + item_id + " 1");
    const before = { chest: 0, bag: 1, first: 0, second: 3, cursor: 0 };
    assert.deepEqual(await probe("remap"), before);
    const attempt = await act({ type: "transfer_item", direction: "put", pos, item_id, count: 1,
      expected_menu_gen, confirm_ambiguous: true });
    assert.notEqual(attempt.status, "completed");
    assert.equal(attempt.receipt.put_count, 0);
    assert.deepEqual(await probe("cells"), before);
    const after = await menu();
    assert.equal(after.menu_generation, expected_menu_gen);
    assert.equal(after.slots[0].item?.item_id, "minecraft:coal");
    check(true, "remapping slots within one window does not move or credit an item");
    await close();
  }
  consoleCmd("clear @a");
  consoleCmd("setblock 0 -60 2 air");
  consoleCmd("kill @e[type=item]");
}
