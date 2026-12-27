import assert from "node:assert/strict";

export async function verifyWrappers({ call, consoleCmd, probe, check, sleep }) {
  const pos = { x: 0, y: -60, z: 2 };
  const menu = async () => (await call("observe", { scope: "menu" })).menu;
  let seq = 0;
  const act = async step => {
    const job = await call("plan_submit", { request_id: "wrapper-" + ++seq, wait_s: 6, steps: [{ id: "act", ...step }] });
    return call("plan_query", { job_id: job.job_id });
  };
  consoleCmd("tp @a 0.5 -60 0.5");
  consoleCmd("clear @a");
  consoleCmd("item replace entity @a inventory.0 with minecraft:coal 3");
  consoleCmd("setblock 0 -60 2 minecraft:chest");
  assert.equal((await act({ type: "open_container", pos })).status, "completed");
  const before = await probe("mix");
  const mixed = await menu();
  assert.deepEqual(mixed.slots.slice(0, 3).map(s => s.owner_kind), ["player", "container", "player"]);
  const pickup = { type: "menu_click", expected_menu_gen: mixed.menu_generation, slot_index: 2 };
  assert.equal((await act(pickup)).status, "completed");
  assert.deepEqual(await probe(), { ...before, bag: 0, cursor: 3 });
  assert.equal((await act(pickup)).status, "completed");
  assert.deepEqual(await probe(), before);
  check(true, "a transparent Forge wrapper picks up and restores the same backpack stack");

  await probe("redirects");
  const view = await menu();
  const expected = ["player", "unknown", "unknown", "player", "unknown", "player", "player", "unknown", "unknown"];
  assert.deepEqual(view.slots.slice(0, expected.length).map(s => s.owner_kind), expected);
  for (const s of view.slots.slice(0, expected.length)) {
    const job = await act({ ...pickup, slot_index: s.index, confirm_ambiguous: true });
    const brief = await call("plan_query", { job_id: job.job_id, detail: "brief" });
    const reason = s.owner_kind === "unknown" ? /ownership/i : s.index === 6 ? /pickup/i : /write/i;
    assert.match(s.blocked_reason, reason);
    assert.equal(s.may_pickup, false);
    assert.ok(!s.confirm_reason);
    assert.match(job.detail, reason);
    assert.match(brief.detail, reason);
    assert.doesNotMatch(brief.detail, /reopen|confirm_ambiguous/i);
    assert.ok(!job.receipt.operations.some(op => op.kind === "menu_click"));
    assert.deepEqual(await probe(), before);
    await call("stop");
  }
  check(true, "redirected writes, unknown ownership, filters and dynamic handlers cannot be confirmed away");

  const own = view.slots.find(s => s.index >= expected.length && s.owner_kind === "player");
  assert.ok(!own.confirm_reason_by_click_type?.QUICK_MOVE);
  assert.match(view.transfer_blocked_reason, /write|ownership/i);
  assert.deepEqual(await probe(), before);
  for (const reason of ["source_unreadable", "access_revoked"]) {
    if (reason === "source_unreadable") {
      await probe("replace");
    } else {
      assert.equal((await act({ type: "open_container", pos })).status, "completed");
      await call("protection", { action: "set_private_chest", pos });
    }
    const hidden = await menu();
    assert.equal(hidden.blocked_reason, reason);
    assert.equal(hidden.slots.length, 0);
    assert.equal(hidden.carried, null);
    assert.equal(hidden.open_pos, null);
    assert.deepEqual(await probe(), before);
    if (reason === "access_revoked") await call("protection", { action: "remove_private_chest", pos });
  }
  check(true, "unreadable and revoked origins mask slot data and never offer layout confirmation");

  for (const [block, shared, dynamic] of [
    ["rftoolspower:coalgenerator", 0, false],
    ["rftoolsstorage:storage_scanner", 2, false],
    ["sophisticatedstorage:chest", 27, true]
  ]) {
    await act({ type: "close_container" });
    consoleCmd("setblock 0 -60 2 air");
    consoleCmd("kill @e[type=item]");
    consoleCmd("setblock 0 -60 2 " + block);
    if (shared === 2) {
      consoleCmd("setblock 0 -59 2 minecraft:hopper[facing=down]");
      consoleCmd("item replace block 0 -59 2 container.0 with minecraft:iron_ingot 3");
      for (let i = 0; i < 40 && (await probe("interfaces")).machine < 3; i++) await sleep(100);
      consoleCmd("setblock 0 -59 2 air");
      consoleCmd("kill @e[type=item]");
    }
    const container = (await call("observe", { scope: "container", block_pos: pos })).container;
    assert.equal((await act({ type: "open_container", pos })).status, "completed");
    const actual = await probe("interfaces");
    const { slots, menu_generation } = await menu();
    assert.equal(actual.own, 36);
    assert.equal(actual.shared, shared);
    assert.equal(actual.differentSide, dynamic);
    assert.equal(slots.filter(s => s.owner_kind === "player").length, actual.own);
    const mapped = slots.filter(s => s.read_source === "block_item_handler");
    assert.equal(mapped.length, dynamic ? 0 : shared);
    const own = slots.find(s => s.owner_kind === "player" && s.item?.item_id === "minecraft:coal");
    assert.ok(own);
    assert.ok(!own.read_source);
    if (shared === 2) {
      assert.deepEqual(mapped.map(s => s.source_slot), [0, 1]);
      assert.equal(container.items.find(i => i.slot === 2)?.item_id, "minecraft:iron_ingot");
      assert.equal(own.index, 2);
    }
    for (const s of [slots[0], ...(dynamic ? [] : [own])]) {
      assert.match(s.blocked_reason, /ownership|write/i);
      const denied = await act({ type: "menu_click", expected_menu_gen: menu_generation,
        slot_index: s.index, confirm_ambiguous: true });
      assert.equal(denied.pause_reason, "ambiguous_slot", denied.detail);
      assert.deepEqual(await probe("interfaces"), actual);
      await call("stop");
    }
    for (const step of [
      { type: "transfer_item", pos, direction: "put", item_id: "minecraft:coal", count: 1 },
      { type: "smelt", pos, recipe_id: "minecraft:iron_ingot_from_smelting_raw_iron", count: 1 }
    ]) {
      const denied = await act({ ...step, expected_menu_gen: menu_generation, confirm_ambiguous: true });
      assert.equal(denied.pause_reason, "ambiguous_slot", denied.detail);
      assert.match(denied.detail, /ownership|write/i);
      assert.doesNotMatch(denied.detail, /reopen|confirm_ambiguous/i);
      assert.equal((await menu()).menu_generation, menu_generation);
      assert.deepEqual(await probe("interfaces"), actual);
      await call("stop");
    }
    check(true, block + " keeps menu, player and machine views separate");
  }
}
