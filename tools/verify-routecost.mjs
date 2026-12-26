import { setTimeout as sleep } from "node:timers/promises";

export async function verifyRouteCost({ call, check, command }) {
  const status = () => call("companion_status", { include_metrics: true });
  const { x, y: base, z } = (await status()).position;
  const y = base + 12;
  const p = (dx, dy = 0, dz = 0) => ({ x: x + dx, y: y + dy, z: z + dz });
  const at = (...d) => Object.values(p(...d)).join(" ");
  const same = (a, b) => a.x === b.x && a.y === b.y && a.z === b.z;
  const block = async (name, pos) => (await call("observe", { scope: "blocks", block_pos: pos,
    radius: 1, vertical_radius: 1, detail: "full", item_filter: "minecraft:" + name })).blocks.blocks
    .some(b => same(b.pos, pos));
  const count = async name => (await call("observe", { scope: "inventory", item_filter: "minecraft:" + name }))
    .inventory.reduce((total, entry) => total + entry.count, 0);
  const ready = async predicate => {
    for (let i = 0; i < 60; i++) {
      if (same((await status()).position, p(0)) && await predicate()) return;
      await sleep(50);
    }
    throw Error("Route fixture did not settle");
  };
  const start = `tp @a ${x + 0.5} ${y} ${z + 0.5} -90 0`;
  const walk = dx => ({ id: "go", type: "move_to", pos: p(dx), range: 0.5 });
  const completedRuns = [];
  async function run(id, steps, breaks = 0, places = 0) {
    const before = (await status()).metrics;
    const result = await call("plan_submit", { request_id: "route-" + id, steps, wait_s: 18,
      budget: { max_steps: steps.length, max_ticks: 340, break_budget: breaks, place_budget: places } });
    const { metrics, position } = await status();
    const job = await call("plan_query", { job_id: result.job_id });
    const ops = job.receipt.operations.filter(op => op.effects === "confirmed").map(op => op.kind);
    const searches = metrics.navigation?.searches - before.navigation?.searches;
    const sample = { ticks: metrics.physics_advance_count - before.physics_advance_count,
      tickP95Ms: metrics.tick_p95_ms, status: job.status, ops,
      breaks: ops.filter(kind => kind === "path_clear").length,
      places: ops.filter(kind => kind === "path_scaffold").length, searchLimit: 4000,
      ...(searches > 0 && { searches, lastSegment: metrics.navigation.estimate }) };
    if (!["reserve-mining", "reserved-budget"].includes(id)) completedRuns.push(sample);
    console.log("route", id, sample);
    return { sample, position };
  }

  command("clear @a");
  command(`setblock ${at(0, -1)} stone`);
  command(`setblock ${at(3, -1)} stone`);
  command(`setblock ${at(1, -1)} stone`);
  command(start);
  command("item replace entity @a weapon.mainhand with cobblestone 1");
  command("item replace entity @a inventory.0 with dirt 1");
  await ready(async () => await count("cobblestone") === 1 && await count("dirt") === 1);
  const place = { id: "target", type: "place_block", item_id: "minecraft:cobblestone", pos: p(3), face: "up" };
  const reserved = await run("reserved", [{ ...walk(2), allow_place: true }, place], 0, 2);
  check(reserved.sample.status === "completed" && same(reserved.position, p(2)) &&
    await block("dirt", p(2, -1)) && await block("cobblestone", p(3)) &&
    await count("cobblestone") === 0 && await count("dirt") === 0 &&
    reserved.sample.ops.join() === "path_scaffold,place_block",
    "move reserves the next step's block and borrows the spare material", reserved.sample);

  // The bridge and the one unfinished goal share a stack. The other goal is already correct.
  command(`setblock ${at(2, -1)} air`);
  command(`setblock ${at(3, -1, 1)} stone`);
  command(start);
  command("item replace entity @a weapon.mainhand with cobblestone 2");
  await ready(async () => await count("cobblestone") === 2 && !await block("dirt", p(2, -1)) &&
    await block("cobblestone", p(3)) && await block("stone", p(3, -1, 1)));
  const shared = await run("shared-stock", [{ ...walk(2), allow_place: true },
    { ...place, ensure: true }, { ...place, id: "missing", pos: p(3, 0, 1), ensure: true }], 0, 3);
  check(shared.sample.status === "completed" && same(shared.position, p(2)) &&
    await block("cobblestone", p(2, -1)) && await block("cobblestone", p(3)) &&
    await block("cobblestone", p(3, 0, 1)) && await count("cobblestone") === 0 &&
    shared.sample.ops.join() === "path_scaffold,place_block",
    "a verified match frees one scaffold from an otherwise reserved stack", shared.sample);

  async function reset(depth = 0, obstacle = null, tool = null, blocks = 0, slot = "inventory.0") {
    command("kill @e[type=item]");
    command("clear @a");
    command(`fill ${at(-2, -1, -12)} ${at(12, -1, 12)} stone`);
    command(`fill ${at(-2, 0, -12)} ${at(12, 4, 12)} air`);
    if (obstacle === "gap") {
      command(`fill ${at(4, -1, 1-depth)} ${at(4, -1, depth-1)} air`);
    } else if (obstacle) {
      command(`fill ${at(4, 1, 1-depth)} ${at(4, 1, depth-1)} ${obstacle}`);
      command(`fill ${at(4, 2, 1-depth)} ${at(4, 2, depth-1)} bedrock`);
    }
    command(start);
    if (tool) command("item replace entity @a weapon.mainhand with " + tool);
    if (blocks) command(`item replace entity @a ${slot} with dirt ${blocks}`);
    await ready(async () => await count("dirt") === blocks && (!tool || await count(tool) === 1) &&
      (!obstacle || (obstacle === "gap" ? !await block("stone", p(4, -1)) : await block(obstacle, p(4, 1)))));
    // A teleport can leave the vanilla airborne penalty active until physics reaches the floor.
    const settled = (await status()).metrics.physics_advance_count + 3;
    await ready(async () => (await status()).metrics.physics_advance_count >= settled);
  }

  async function passage(id, depth, obstacle, tool, blocks, expected, permitted = true) {
    await reset(depth, obstacle, tool, blocks);
    const bridge = obstacle === "gap";
    const move = { ...walk(8), allow_clear: !bridge && permitted, allow_place: bridge && permitted };
    const { sample, position } = await run(id, [move], bridge ? 0 : 1, bridge ? 1 : 0);
    const written = bridge ? await block("dirt", p(4, -1)) : !await block(obstacle, p(4, 1));
    const used = bridge ? blocks - await count("dirt") : 0;
    check(sample.status === "completed" && same(position, p(8)) && written === expected &&
      used === (bridge && expected ? 1 : 0) &&
      sample.ops.join() === (expected ? bridge ? "path_scaffold" : "path_clear" : ""),
      "same destination via " + id, { ...sample, used, depth });
  }
  // Two breaks can clear the passage and the remaining target. An air goal needs no third break.
  await reset(13, "stone", "diamond_pickaxe");
  const clear = await run("air-goal", [{ ...walk(8), allow_clear: true },
    { id: "empty", type: "break_block", pos: p(9), ensure: true },
    { id: "solid", type: "break_block", pos: p(9, -1), ensure: true }], 2);
  check(clear.sample.status === "completed" && same(clear.position, p(8)) &&
    !await block("stone", p(4, 1)) && !await block("stone", p(9, -1)) &&
    clear.sample.ops.join() === "path_clear,break_block",
    "an air goal leaves room to clear the passage and the remaining block", clear.sample);

  await reset(6, "stone", "diamond_pickaxe");
  const previewed = await run("after-look", [{ id: "look", type: "look_at", pos: p(0, 1, 4) },
    { ...walk(8), allow_clear: true }], 1);
  check(previewed.sample.status === "completed" && same(previewed.position, p(8)) &&
    !await block("stone", p(4, 1)) && previewed.sample.ops.join() === "path_clear",
    "a preview during the preceding step still considers clearing", previewed.sample);
  await passage("short-bypass", 1, "stone", "diamond_pickaxe", 0, false);
  await passage("long-bypass", 6, "stone", "diamond_pickaxe", 0, false, false);
  await passage("long-pick", 6, "stone", "diamond_pickaxe", 0, true);
  await passage("long-stick", 6, "stone", "stick", 0, false);
  await passage("long-soft", 6, "dirt", "stick", 0, true);
  await passage("gap-full", 4, "gap", "stick", 64, true);
  await passage("gap-last", 4, "gap", "stick", 1, false);

  for (const dx of [2, 8, 10]) {
    await reset();
    const { sample, position } = await run("walk-" + dx, [walk(dx)]);
    check(sample.status === "completed" && same(position, p(dx)), "plain walk " + dx, sample);
  }
  for (const [angle, pos] of [[0, p(4, 1)], [90, p(0, 1, 4)], [180, p(-4, 1)]]) {
    await reset();
    const { sample } = await run("turn-" + angle, [{ id: "face", type: "look_at", pos }]);
    check(sample.status === "completed", "turn " + angle, sample);
  }
  for (const [material, tool] of [["stone", "diamond_pickaxe"], ["dirt", "stick"], ["stone", "stick"]]) {
    await reset(13, material, tool);
    const { sample, position } = await run("mine-" + material + tool, [{ ...walk(8), allow_clear: true }], 1);
    check(sample.status === "completed" && same(position, p(8)) && !await block(material, p(4, 1)) &&
      sample.ops.join() === "path_clear", "clear one " + material + " with " + tool, sample);
  }
  for (const slot of ["weapon.mainhand", "inventory.0"]) {
    await reset(13, "gap", null, 1, slot);
    const { sample, position } = await run("bridge-" + slot, [{ ...walk(8), allow_place: true }], 0, 1);
    check(sample.status === "completed" && same(position, p(8)) && await block("dirt", p(4, -1)) &&
      await count("dirt") === 0 && sample.ops.join() === "path_scaffold", "bridge from " + slot, sample);
  }

  await reset(13, "gap", "cobblestone", 1);
  const limited = await run("reserved-budget", [{ ...walk(8), allow_place: true }, { ...place, pos: p(9) }], 0, 1);
  check(limited.sample.status === "blocked" && limited.sample.ops.length === 0 &&
    await count("cobblestone") === 1 && await count("dirt") === 1 && !await block("dirt", p(4, -1)),
    "move cannot spend the place reserved by a later target", limited.sample);

  await reset(13, "stone", "diamond_pickaxe");
  const mining = await run("reserve-mining", [{ ...walk(8), allow_clear: true },
    { id: "target", type: "break_block", pos: p(9, -1) }], 1);
  check(mining.sample.status === "blocked" && mining.sample.ops.length === 0 &&
    await block("stone", p(4, 1)) && await block("stone", p(9, -1)),
    "move cannot spend the break reserved by a later target", mining.sample);

  const failures = completedRuns.filter(r => r.status !== "completed").length;
  check(failures === 0, "calibration and feasible journeys all completed",
    { attempts: completedRuns.length, failures, failureRate: failures / completedRuns.length });
  return (await status()).position;
}
