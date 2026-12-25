import { setTimeout as sleep } from "node:timers/promises";

export async function verifyScaffold({ call, check, child }) {
  const here = async () => (await call("companion_status")).position;
  const { x, y: base, z } = await here();
  const y = base + 12;
  const point = (dy, dz = 0) => ({ x, y: y + dy, z: z + dz });
  const same = (a, b) => a.x === b.x && a.y === b.y && a.z === b.z;
  const block = async (name, pos) => (await call("observe", { scope: "blocks", block_pos: pos,
    radius: 1, vertical_radius: 1, detail: "full", item_filter: "minecraft:" + name })).blocks.blocks
    .find(b => same(b.pos, pos));
  const count = async name => (await call("observe", { scope: "inventory", item_filter: "minecraft:" + name }))
    .inventory.reduce((total, entry) => total + entry.count, 0);
  const waitFor = async predicate => {
    for (let i = 0; i < 80; i++) {
      if (await predicate()) return;
      await sleep(40);
    }
    throw Error("Scaffold fixture did not settle");
  };
  const submit = async (id, step, places, wait_s = 14) => call("plan_submit", {
    request_id: "scaffold-" + id, steps: [{ id, ...step }], wait_s,
    budget: { max_steps: 1, max_ticks: 240, break_budget: step.type === "break_block" ? 1 : 0, place_budget: places }
  });
  const job = async result => {
    const query = await call("plan_query", { job_id: result.job_id });
    console.log("scaffold", query.status, query.receipt?.operations.map(o => [o.kind, o.effects, o.issued_at_tick]));
    return query;
  };
  const command = (...lines) => child.stdin.write(lines.join("\n") + "\n");
  const start = `tp @a ${x+0.5} ${y} ${z+0.5} 0 0`;
  command("scoreboard objectives add ovo_jumps minecraft.custom:minecraft.jump",
    "clear @a", `setblock ${x} ${y-1} ${z} stone`, `setblock ${x} ${y+7} ${z} stone`,
    start, "item replace entity @a weapon.mainhand with minecraft:cobblestone 1", "item replace entity @a inventory.0 with minecraft:dirt 1");
  await waitFor(async () => same(await here(), point(0)) && await count("dirt") === 1 && await count("cobblestone") === 1);
  const place = { type: "place_block", pos: point(6), face: "down", item_id: "minecraft:cobblestone",
    auto_approach: true, allow_place: true };
  const blocked = async (id, step, budget, dirt = 1) => {
    const failed = await job(await submit(id, step, budget));
    check(failed.status === "blocked" && failed.receipt.operations.length === 0 && same(await here(), point(0)) &&
      await count("dirt") === dirt && await count("cobblestone") === 1 && !await block("dirt", point(0)) &&
      !await block("cobblestone", place.pos), id + " preserves both target and materials");
  };
  await blocked("without-permission", { ...place, allow_place: false }, 2);
  await blocked("reserved-budget", place, 1);
  await blocked("reserved-use-budget", { ...place, type: "use_block", pos: point(7) }, 1);
  await call("protection", { action: "set_zone", name: "scaffold", min: point(0), max: point(0) });
  await blocked("protected-landing", place, 2);
  await call("protection", { action: "remove_zone", name: "scaffold" });
  command("clear @a minecraft:dirt");
  await waitFor(async () => await count("dirt") === 0);
  await blocked("reserved-block", place, 2, 0);
  const delivery = await job(await call("plan_submit", {
    request_id: "scaffold-delivery", wait_s: 14,
    steps: [{ id: "climb", type: "move_to", pos: point(1), range: 0.5, allow_place: true },
      { id: "give", type: "deliver_to_owner", item_id: "minecraft:cobblestone", count: 1 }],
    budget: { max_steps: 2, max_ticks: 240, break_budget: 0, place_budget: 1 }
  }));
  check(delivery.status === "blocked" && delivery.receipt.operations.length === 0 &&
    same(await here(), point(0)) && await count("cobblestone") === 1 && !await block("cobblestone", point(0)),
    "navigation may not spend the only block reserved for delivery");
  command("item replace entity @a inventory.0 with minecraft:dirt 1");
  await waitFor(async () => await count("dirt") === 1);
  const high = await job(await submit("high", place, 2));
  check(high.status === "completed" && same(await here(), point(1)) && await block("dirt", point(0)) &&
    await block("cobblestone", place.pos) && await count("dirt") === 0 && await count("cobblestone") === 0,
    "jump, place a temporary support and reach the ceiling with the reserved block");
  let tail = "";
  const receive = chunk => { tail = (tail + chunk).slice(-2048); };
  child.stdout.on("data", receive);
  try {
    command("scoreboard players get @a[limit=1] ovo_jumps");
    const jumps = () => Number(tail.match(/\b(\d+) \[ovo_jumps\]/)?.[1]);
    await waitFor(() => Number.isFinite(jumps()));
    check(jumps() === 1, "vanilla jump statistic records one takeoff", { jumps: jumps() });
  } finally {
    child.stdout.off("data", receive);
  }
  const ops = high.receipt.operations;
  check(ops.length === 2 && ops[0].kind === "path_scaffold" && ops[1].kind === "place_block" &&
    ops.every(op => op.effects === "confirmed") && ops[1].issued_at_tick > ops[0].settled_at_tick,
    "scaffold and target settle separately in the same job");

  const emptyColumn = () => command("clear @a", `fill ${x} ${y} ${z} ${x} ${y+9} ${z} air`, start,
    "item replace entity @a weapon.mainhand with minecraft:cobblestone 1");
  emptyColumn();
  command(`setblock ${x} ${y+8} ${z} stone`, "give @a dirt 2");
  await waitFor(async () => same(await here(), point(0)) && await count("dirt") === 2 && await block("stone", point(8)));
  const stoppedId = await submit("interrupt", { ...place, pos: point(7) }, 3, 0);
  await waitFor(() => block("dirt", point(0)));
  await call("stop");
  await sleep(700);
  const stopped = await job(stoppedId);
  check(stopped.status === "stopped" && stopped.receipt.operations.length === 1 &&
    stopped.receipt.operations[0].kind === "path_scaffold" && await count("dirt") === 1 &&
    await count("cobblestone") === 1 && !await block("dirt", point(1)) && !await block("cobblestone", point(7)),
    "stop retains the first support without another placement");

  emptyColumn();
  command(`setblock ${x} ${y+7} ${z} stone`, "give @a dirt 1");
  await waitFor(async () => same(await here(), point(0)) && await count("dirt") === 1 && await block("stone", point(7)));
  const changedId = await submit("withdraw", place, 2, 0);
  await waitFor(() => block("dirt", point(0)));
  command(`setblock ${x} ${y} ${z} air`);
  await waitFor(async () => same(await here(), point(0)) && !(await call("companion_status")).active_job_id);
  const changed = await job(changedId);
  check(changed.status === "blocked" && changed.receipt.operations.length === 1 &&
    changed.receipt.operations[0].kind === "path_scaffold" && await count("dirt") === 0 &&
    await count("cobblestone") === 1 && !await block("cobblestone", place.pos),
    "withdrawn support prevents a midair target write and the spent block stays charged");

  // No far bank or adjacent side wall to click. Only the exposed edge under the player is available.
  const glass = point(4, -6);
  command("clear @a", `setblock ${x} ${y} ${z} air`, `setblock ${x} ${y-1} ${z-1} stone`,
    `setblock ${x} ${glass.y} ${glass.z} glass`, start, "item replace entity @a weapon.mainhand with minecraft:stick 1", "give @a dirt 1");
  await waitFor(async () => same(await here(), point(0)) && await count("dirt") === 1 && await block("glass", glass));
  const bridge = await job(await submit("outer", { type: "break_block", pos: glass, face: "south",
    allow_place: true, auto_approach: true }, 1));
  const hand = (await call("get_events", { brief_state: true, summary: true })).brief_state.main_hand;
  check(bridge.status === "completed" && (await here()).y === y && await block("dirt", point(-1, -2)) &&
    !await block("glass", glass) && await count("dirt") === 0 && hand?.item_id === "minecraft:stick",
    "extend the open edge to break a distant block and restore the original hand");
  const outer = bridge.receipt.operations;
  check(outer.length === 2 && outer[0].kind === "path_scaffold" && outer[1].kind === "break_block" &&
    outer.every(op => op.effects === "confirmed"), "bridge and break each settle once");
  return here();
}
