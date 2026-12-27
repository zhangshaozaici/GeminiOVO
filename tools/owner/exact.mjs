import assert from "node:assert/strict";

export async function verifyExact({ call, probe, check, consoleCmd, sleep }) {
  const pos = { x: 0, y: -60, z: 2 };
  const item_id = "minecraft:iron_ingot";
  let seq = 0;
  const request = step => ({ request_id: "exact-" + ++seq, wait_s: 5, steps: [{ id: "act", ...step }] });
  const act = async input => {
    const job = await call("plan_submit", input);
    return call("plan_query", { job_id: job.job_id });
  };
  const close = async () => {
    await call("stop");
    assert.equal((await act(request({ type: "close_container" }))).status, "completed");
    consoleCmd("clear @a");
    consoleCmd("setblock 0 -60 2 air");
    consoleCmd("kill @e[type=item]");
  };
  const fill = () => {
    for (let i = 0; i < 35; i++) consoleCmd("item replace entity @a " +
      (i < 9 ? "hotbar." + i : "inventory." + (i - 9)) + " with minecraft:dirt 64");
  };
  const open = async () => {
    assert.equal((await act(request({ type: "open_container", pos }))).status, "completed");
    return (await call("observe", { scope: "menu" })).menu.menu_generation;
  };
  consoleCmd("tp @a 0.5 -60 0.5");
  consoleCmd("clear @a");
  {
    consoleCmd("setblock 0 -60 2 minecraft:furnace");
    consoleCmd("item replace block 0 -60 2 container.2 with " + item_id + " 33");
    const expected_menu_gen = await open();
    const before = await probe("filter");
    const result = await act(request({ type: "transfer_item", pos, direction: "take", item_id, count: 32,
      expected_menu_gen, confirm_ambiguous: true, allow_partial: false }));
    assert.deepEqual(await probe("exact"), before);
    assert.equal(result.supply.state, "cannot_split");
    check(true, "a destination accepting the first pickup but rejecting the second prevents all strict writes");
    await close();
  }
  for (const change of ["disable", "disturb"]) {
    consoleCmd("setblock 0 -60 2 minecraft:furnace");
    consoleCmd("item replace block 0 -60 2 container.2 with " + item_id + " 33");
    const expected_menu_gen = await open();
    await probe(change);
    const result = await act(request({ type: "transfer_item", pos, direction: "take", item_id, count: 32,
      expected_menu_gen, confirm_ambiguous: true, allow_partial: false }));
    const placed = change === "disable";
    assert.deepEqual(await probe("exact"), { input: 0, fuel: 0, output: 16, bag: placed ? 17 : 0,
      other: placed ? 0 : 1, cursor: placed ? 0 : 17, pickups: placed ? 2 : 1 });
    assert.notEqual(result.status, "completed");
    assert.equal(result.supply.confirmed, placed ? 17 : 0);
    check(true, change + " between inputs prevents both another pickup and a follow-up placement");
    await close();
  }
  {
    consoleCmd("setblock 0 -60 2 minecraft:furnace");
    consoleCmd("item replace block 0 -60 2 container.2 with " + item_id + " 64");
    const expected_menu_gen = await open();
    await probe("count");
    const input = request({ type: "transfer_item", pos, direction: "take", item_id, count: 63,
      expected_menu_gen, confirm_ambiguous: true, allow_partial: false });
    const job = await call("plan_submit", { ...input, wait_s: 0 });
    let first;
    for (let i = 0; i < 40; i++) {
      first = await probe("exact");
      if (first.pickups) break;
    }
    assert.ok(first.pickups > 0);
    await call("protection", { action: "set_private_chest", pos });
    const revoked = await probe("exact");
    assert.ok(revoked.output > 1);
    await sleep(300);
    const stopped = await probe("exact");
    assert.equal(stopped.pickups, revoked.pickups);
    assert.equal(stopped.bag + stopped.output + stopped.cursor, 64);
    assert.equal(stopped.input + stopped.fuel, 0);
    await call("protection", { action: "remove_private_chest", pos });
    const replay = await act(input);
    assert.equal(replay.job_id, job.job_id);
    assert.notEqual(replay.status, "completed");
    assert.equal((await probe("exact")).pickups, stopped.pickups);
    check(true, "revoking permission after a native pickup blocks every remaining click, including on replay");
    await close();
  }
  for (const block of ["minecraft:furnace", "ironfurnaces:iron_furnace"]) {
    // Exact pickup or a refusal before the first input, with no intervening MCP reads.
    for (const [stock, count, moved, fixture = "empty"] of [
      [33, 32, 32], [33, 17, 17, "full"], [35, 31, 31], [33, 33, 33], [33, 1, 0], [35, 30, 0],
      [33, 32, 0, "capacity"], [35, 30, 27, "partial"]
    ]) {
      consoleCmd("setblock 0 -60 2 " + block);
      consoleCmd("item replace block 0 -60 2 container.2 with " + item_id + " " + stock);
      const start = { input: 0, fuel: 0, output: stock, bag: 0, other: 0, cursor: 0, pickups: 0 };
      if (fixture === "full") {
        consoleCmd("item replace block 0 -60 2 container.0 with minecraft:raw_iron 64");
        start.input = 64;
      }
      if (fixture === "capacity") {
        fill();
        consoleCmd("item replace entity @a inventory.26 with minecraft:iron_ingot 63");
        start.bag = 63;
        start.other = 35 * 64;
      }
      const expected_menu_gen = await open();
      assert.deepEqual(await probe("count"), start);
      const input = request({ type: "transfer_item", pos, direction: "take", item_id, count,
        expected_menu_gen, confirm_ambiguous: true, allow_partial: fixture === "partial" });
      const result = await act(input);
      const after = await probe("exact");
      assert.deepEqual(after, { ...start, output: stock - moved, bag: start.bag + moved,
        pickups: moved ? after.pickups : 0 });
      assert.equal(result.supply.confirmed, moved);
      assert.equal(result.supply.remaining, count - moved);
      assert.equal(result.receipt.taken_count, moved);
      assert.equal(result.receipt.deficit_count, count - moved);
      if (moved) {
        assert.equal(result.status, "completed", result.detail);
        assert.ok(after.pickups >= 2);
      } else {
        assert.notEqual(result.status, "completed");
        if (fixture === "capacity") {
          assert.equal(result.supply.state, "capacity_short");
        } else {
          assert.equal(result.supply.state, "cannot_split");
          assert.notEqual(result.pause_reason, "insufficient_stock");
        }
      }
      assert.equal((await act(input)).job_id, result.job_id);
      assert.deepEqual(await probe("exact"), after);
      check(true, block + " " + stock + " -> take " + count + " (" + fixture + ")",
        { moved, clicks: after.pickups, extraObservations: 0, replayClicks: 0,
          receiptBytes: Buffer.byteLength(JSON.stringify(result.receipt)) });
      await close();
    }
  }

  consoleCmd("setblock 0 -60 2 minecraft:chest");
  consoleCmd("item replace block 0 -60 2 container.0 with minecraft:iron_ingot{sample:1} 1");
  consoleCmd("item replace block 0 -60 2 container.1 with minecraft:iron_ingot 32");
  fill();
  const before = { chest: 33, first: 1, second: 32, bag: 0, cursor: 0 };
  assert.deepEqual(await probe("cells"), before);
  const mixed = await act(request({ type: "transfer_item", pos, direction: "take", item_id, count: 32,
    allow_partial: false }));
  assert.deepEqual(await probe("cells"), { ...before, chest: 1, second: 0, bag: 32 });
  assert.equal(mixed.status, "completed", mixed.detail);
  check(true, "one free slot goes to the variant that can satisfy the whole request");
  await close();
}
