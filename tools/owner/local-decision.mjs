import assert from "node:assert/strict";

// Uses the disposable owner witness and ordinary release JAR. Only MCP dispatches inputs.
export async function verifyLocalDecisions({ call, check, consoleCmd, probe }) {
  const item_id = "minecraft:bricks";
  const origin = () => consoleCmd("tp @a 0.5 -60 0.5");
  const read = job_id => call("plan_query", { job_id });
  const act = async args => read((await call("plan_submit", { ...args, wait_s: 12 })).job_id);
  origin();
  consoleCmd("clear @a");
  consoleCmd("give @a minecraft:bricks 1");
  const pile = (x, tag) => consoleCmd("summon minecraft:item " + x +
    ' -59.8 0.5 {Tags:["' + tag + '"],Item:{id:"minecraft:bricks",Count:1b},PickupDelay:0s}');
  pile(5.5, "near");
  pile(-6.5, "spare");
  assert.equal((await probe()).bricks, 1);
  const pickup = await act({ request_id: "local-pickup", budget: { max_steps: 1, max_ticks: 180 },
    objective: { inventory: { [item_id]: 2 }, pickup_radius: 9 } });
  assert.equal(pickup.status, "completed", pickup.detail);
  assert.equal((await probe()).bricks, 2);
  assert.equal(pickup.supply.target, 2);
  assert.equal(pickup.supply.remaining, 0);
  consoleCmd("execute if entity @e[type=item,tag=spare] run setblock -3 -60 0 minecraft:stone");
  assert.equal((await probe("sources")).marker, "Block{minecraft:stone}");
  check(true, "a counted objective stops on the first verified gain and leaves a separate surplus pile");
  consoleCmd("kill @e[type=item,tag=spare]");
  consoleCmd("setblock -3 -60 0 air");
  origin();
  consoleCmd("clear @a");

  const cells = [1, 2].map(x => ({ x, y: -60, z: 2 }));
  const place = { type: "place_block", item_id, auto_equip: true, face: "up" };
  const batch = ensure => [{ id: "line", for_each_pos: cells, body_steps: [{ ...place, ensure }] }];
  const budget = { place_budget: 2, break_budget: 0, max_steps: 3, max_ticks: 180 };
  const air = "Block{minecraft:air}", bricks = "Block{minecraft:bricks}";
  const decision = async job_id => (await call("observe", { job_id, scope: "decision" })).job;
  consoleCmd("give @a minecraft:bricks 1");
  const before = { bricks: 1, tile1: air, tile2: air };
  assert.deepEqual(await probe(), before);
  const short = await act({ request_id: "local-short", budget, steps: batch(false) });
  assert.equal(short.pause_reason, "insufficient_stock", short.detail);
  assert.equal(short.completed_steps, 0);
  assert.deepEqual(await probe(), before);
  const gap = await decision(short.job_id);
  assert.equal(gap.inventory_gap[item_id], 1);
  assert.equal(gap.requirements.fixed.items[item_id], 2);
  assert.equal(gap.remaining_place_budget, 2);
  check(true, "a known shortage stops the fixed row before the first input with a concrete deficit");

  consoleCmd("give @a minecraft:bricks 1");
  assert.equal((await probe()).bricks, 2);
  const disturbed = { request_id: "local-disturbed", budget, steps: [
    { ...place, id: "first", pos: cells[0] }, { id: "hold", type: "wait", ticks: 25 },
    { ...place, id: "last", pos: cells[1] }
  ] };
  const started = await call("plan_submit", disturbed);
  for (let n = 0; n < 60 && (await probe()).tile1 !== bricks; n++) {}
  consoleCmd("clear @a minecraft:bricks 1");
  const removed = { bricks: 0, tile1: bricks, tile2: air };
  assert.deepEqual(await probe(), removed);
  const stopped = await act(disturbed);
  assert.equal(stopped.job_id, started.job_id);
  assert.equal(stopped.pause_reason, "insufficient_stock", stopped.detail);
  const blocked = await decision(stopped.job_id);
  assert.equal(blocked.remaining_place_budget, 1);
  assert.equal(blocked.inventory_gap[item_id], 1);
  assert.deepEqual(blocked.attempts, [{ step_id: "first", type: "place_block" }]);
  assert.ok(blocked.options.includes("replenish") && blocked.options.includes("revise_goal"));
  assert.deepEqual(await probe(), removed);
  check(true, "removed stock hands back only the remainder and the input already attempted");

  consoleCmd("setblock 1 -60 2 air");
  consoleCmd("setblock 2 -60 2 minecraft:bricks");
  consoleCmd("give @a minecraft:bricks 1");
  assert.deepEqual(await probe(), { bricks: 1, tile1: air, tile2: bricks });
  const ensured = await act({ request_id: "local-ensured", steps: batch(true),
    budget: { ...budget, place_budget: 1 } });
  assert.equal(ensured.status, "completed", ensured.detail);
  assert.equal(ensured.block_goals.satisfied, 2);
  assert.equal(ensured.block_goals.written, 1);
  assert.equal(ensured.remaining_place_budget, 0);
  assert.deepEqual(await probe(), { bricks: 0, tile1: bricks, tile2: bricks });
  check(true, "a prefilled target needs neither a second write nor a second item");

  consoleCmd("fill 1 -60 2 2 -60 2 air");
}
