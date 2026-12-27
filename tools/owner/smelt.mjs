import assert from "node:assert/strict";

export async function verifySmelt({ call, probe, check, consoleCmd }) {
  const pos = { x: 0, y: -60, z: 2 };
  const fire = { id: "fire", type: "smelt", pos, recipe_id: "minecraft:iron_ingot_from_smelting_raw_iron",
    fuel_item_id: "minecraft:coal", allow_partial: false };
  let seq = 0;
  const request = step => ({ request_id: "smelt-output-" + ++seq, wait_s: 5, steps: [{ id: "act", ...step }] });
  const act = async input => {
    const job = await call("plan_submit", input);
    return call("plan_query", { job_id: job.job_id });
  };
  const replay = async (input, result, expected) => {
    assert.equal((await act(input)).job_id, result.job_id);
    assert.deepEqual(await probe("exact"), expected);
  };
  const close = async () => {
    await call("stop");
    assert.equal((await act(request({ type: "close_container" }))).status, "completed");
    consoleCmd("clear @a");
    consoleCmd("setblock 0 -60 2 air");
    consoleCmd("kill @e[type=item]");
  };
  consoleCmd("tp @a 0.5 -60 0.5");
  consoleCmd("clear @a");
  for (const allow_partial of [false, true]) {
    consoleCmd("setblock 0 -60 2 minecraft:furnace");
    consoleCmd("item replace block 0 -60 2 container.2 with minecraft:iron_ingot 4");
    const before = { output: 4, input: 0, fuel: 0, cursor: 0, ingots: 0, raw: 0, coal: 0 };
    assert.deepEqual(await probe(), before);
    const result = await act(request({ ...fire, count: 5, allow_partial }));
    const moved = allow_partial ? 4 : 0;
    assert.deepEqual(await probe(), { ...before, output: 4 - moved, ingots: moved });
    assert.equal(result.status === "completed", allow_partial, result.detail);
    assert.equal(result.receipt.taken_count, moved);
    assert.equal(result.receipt.deficit_count, 5 - moved);
    check(true, "existing output below target without ore, allow_partial=" + allow_partial);
    await close();
  }
  for (const block of ["minecraft:furnace", "ironfurnaces:iron_furnace"]) {
    for (const [stock, count, moved, reason] of [[33, 32, 32], [33, 1, 0, "cannot_split"],
      [32, 32, 32], [33, 32, 0, "capacity_short"]]) {
      consoleCmd("setblock 0 -60 2 " + block);
      consoleCmd("item replace block 0 -60 2 container.2 with minecraft:iron_ingot " + stock);
      const before = { output: stock, input: 0, fuel: 0, cursor: 0, ingots: 0, raw: 2, coal: 3 };
      if (reason === "capacity_short") {
        for (let i = 0; i < 36; i++) consoleCmd("item replace entity @a " +
          (i < 9 ? "hotbar." + i : "inventory." + (i - 9)) + " with minecraft:dirt 64");
        consoleCmd("item replace entity @a inventory.26 with minecraft:iron_ingot 63");
        before.ingots = 63;
      }
      consoleCmd("item replace entity @a inventory.0 with minecraft:raw_iron 2");
      consoleCmd("item replace entity @a hotbar.8 with minecraft:coal 3");
      assert.deepEqual(await probe(), before);
      const start = await probe("count");
      const input = request({ ...fire, count });
      const result = await act(input);
      assert.deepEqual(await probe(), { ...before, output: stock - moved, ingots: before.ingots + moved });
      assert.equal(result.status === "completed", !!moved, result.detail);
      assert.equal(result.receipt.taken_count, moved);
      assert.equal(result.receipt.deficit_count, count - moved);
      assert.equal(result.supply.confirmed, moved);
      assert.equal(result.supply.remaining, count - moved);
      assert.equal(result.supply.state, reason ?? "satisfied");
      const after = await probe("exact");
      assert.deepEqual(after, { ...start, output: stock - moved, bag: start.bag + moved, pickups: moved ? after.pickups : 0 });
      if (moved) assert.ok(after.pickups >= 2);
      await replay(input, result, after);
      check(true, block + " smelt " + stock + " -> " + count + " (" + result.supply.state + ")",
        { moved, clicks: after.pickups, extraObservations: 0, replayClicks: 0,
          receiptBytes: Buffer.byteLength(JSON.stringify(result.receipt)) });
      await close();
    }
  }
  {
    consoleCmd("setblock 0 -60 2 minecraft:furnace");
    consoleCmd("item replace block 0 -60 2 container.2 with minecraft:iron_ingot{sample:1} 1");
    consoleCmd("item replace entity @a inventory.0 with minecraft:raw_iron 2");
    consoleCmd("item replace entity @a hotbar.8 with minecraft:coal 3");
    const before = { output: 1, input: 0, fuel: 0, cursor: 0, ingots: 0, raw: 2, coal: 3 };
    assert.deepEqual(await probe(), before);
    const result = await act(request({ ...fire, count: 1 }));
    assert.deepEqual(await probe(), before);
    assert.notEqual(result.status, "completed");
    assert.equal(result.receipt.taken_count, 0);
    assert.equal(result.receipt.deficit_count, 1);
    check(true, "a different variant in the output never authorizes collection or additional fuel");
    await close();
  }
  {
    consoleCmd("setblock 0 -60 2 minecraft:furnace");
    consoleCmd("item replace block 0 -60 2 container.2 with minecraft:iron_ingot 33");
    await probe("count");
    await probe("variant");
    const input = request({ ...fire, count: 32 });
    const result = await act(input);
    const after = { output: 0, input: 0, fuel: 0, bag: 32, other: 0, cursor: 1, pickups: 1 };
    assert.deepEqual(await probe("exact"), after);
    assert.notEqual(result.status, "completed");
    assert.equal(result.receipt.taken_count, 0);
    assert.equal(result.receipt.deficit_count, 32);
    assert.equal(result.supply.state, "unconfirmed");
    assert.equal(result.supply.cursor_count, 1);
    assert.equal(result.next_action, "inspect_menu");
    await replay(input, result, after);
    check(true, "an unrelated variant appearing during collection requires inspection without retry");
    await close();
  }
  for (const [phase, bag, cursor, pickups] of [["pausePick", 0, 17, 1], ["pausePlace", 17, 0, 2]]) {
    consoleCmd("setblock 0 -60 2 minecraft:furnace");
    consoleCmd("item replace block 0 -60 2 container.2 with minecraft:iron_ingot 33");
    await probe("count");
    await probe(phase);
    const input = request({ ...fire, count: 32 });
    const pending = call("plan_submit", input);
    assert.equal((await probe("checkpoint")).issued, true);
    await call("stop");
    const { job_id } = await pending;
    const result = await call("plan_query", { job_id });
    const after = { output: 16, input: 0, fuel: 0, bag, other: 0, cursor, pickups };
    assert.deepEqual(await probe("exact"), after);
    assert.equal(result.status, "stopped");
    assert.equal(result.receipt.taken_count, bag);
    assert.equal(result.receipt.deficit_count, 32 - bag);
    assert.equal(result.supply.confirmed, bag);
    assert.equal(result.supply.remaining, 32 - bag);
    assert.equal(result.supply.cursor_count, cursor);
    assert.equal(result.next_action, "inspect_menu");
    await replay(input, result, after);
    check(true, "stop during smelt " + phase + " settles the issued input without a follow-up click");
    await close();
  }
  {
    // One native cooking cycle finishes between the initial observation and the first collection input.
    consoleCmd('setblock 0 -60 2 minecraft:furnace[lit=true]{BurnTime:200s,CookTime:170s,CookTimeTotal:200s,' +
      'Items:[{Slot:0b,id:"minecraft:raw_iron",Count:1b},{Slot:2b,id:"minecraft:iron_ingot",Count:32b}]}');
    assert.deepEqual(await probe("count"), { input: 1, fuel: 0, output: 32, bag: 0, other: 0, cursor: 0, pickups: 0 });
    const input = request({ ...fire, count: 32 });
    input.steps.unshift({ id: "wait", type: "wait", ticks: 40 });
    const result = await act(input);
    const after = await probe("exact");
    assert.deepEqual(after, { input: 0, fuel: 0, output: 1, bag: 32, other: 0, cursor: 0, pickups: 10 });
    assert.equal(result.status, "completed", result.detail);
    assert.equal(result.receipt.taken_count, 32);
    assert.equal(result.receipt.deficit_count, 0);
    await replay(input, result, after);
    check(true, "a newly cooked item changes the split but does not count as a receipt");
    await close();
  }
}
