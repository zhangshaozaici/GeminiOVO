import assert from "node:assert/strict";

export async function verifySmelt({ call, probe, check, consoleCmd, sleep }) {
  const pos = { x: 0, y: -60, z: 2 };
  const fire = { id: "fire", type: "smelt", pos, recipe_id: "minecraft:iron_ingot_from_smelting_raw_iron",
    fuel_item_id: "minecraft:coal", allow_partial: false };
  let seq = 0;
  const request = step => ({ request_id: "smelt-output-" + ++seq, wait_s: 5, steps: [{ id: "act", ...step }] });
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
    consoleCmd("setblock 0 -60 2 " + block);
    consoleCmd("item replace block 0 -60 2 container.2 with minecraft:iron_ingot 33");
    consoleCmd("item replace entity @a inventory.0 with minecraft:raw_iron 2");
    consoleCmd("item replace entity @a hotbar.8 with minecraft:coal 3");
    const before = { output: 33, input: 0, fuel: 0, cursor: 0, ingots: 0, raw: 2, coal: 3 };
    assert.deepEqual(await probe(), before);
    const input = request({ ...fire, count: 32 });
    const result = await act(input);
    assert.deepEqual(await probe(), { ...before, output: 1, ingots: 32 });
    assert.equal(result.status, "completed", result.detail);
    assert.equal(result.receipt.taken_count, 32);
    assert.equal(result.receipt.deficit_count, 0);
    check(true, block + " leaves the surplus in the output and spends no raw materials or fuel");
    await close();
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
}
