import { setTimeout as sleep } from "node:timers/promises";

export async function verifyArrival({ call, check, child }) {
  const { x, y: base, z } = (await call("companion_status")).position;
  const y = base + 8;
  const here = async () => (await call("companion_status")).position;
  const run = async (id, step, places = 0) => {
    const result = await call("plan_submit", { request_id: id, wait_s: 8, steps: [{ id, ...step }],
      budget: { max_steps: 1, max_ticks: 120, break_budget: 0, place_budget: places } });
    const query = await call("plan_query", { job_id: result.job_id });
    console.log(id, query.status, query.completed_steps, query.pause_reason);
    return query;
  };
  const waitFor = async predicate => {
    for (let i = 0; i < 50; i++) {
      const pos = await here();
      if (predicate(pos)) return pos;
      await sleep(50);
    }
    throw Error("arrival fixture not ready");
  };

  child.stdin.write(`fill ${x-3} ${y-1} ${z-3} ${x+4} ${y-1} ${z+4} stone\ntp @a ${x+0.5} ${y} ${z+0.5}\n`);
  await waitFor(p => p.y === y);
  const move = { type: "move_to", pos: { x: x+2, y, z: z+2 }, range: 2.25 };
  const near = await run("reach-radius", move);
  await sleep(350); // allow real braking after release
  const end = await here();
  const offset = Math.abs(end.x - x) + Math.abs(end.z - z);
  check(near.status === "completed" && end.y === y && offset === 1 && Math.hypot(end.x-x-2, end.z-z-2) <= move.range,
    "radius ends on an adjacent axis cell after braking", { offset });
  const same = (a, b) => a.x === b.x && a.y === b.y && a.z === b.z;
  check((await run("already-in-range", move)).status === "completed" && same(end, await here()),
    "repeating a legal radius move leaves the player in place");
  const precise = await run("reach-exact", { ...move, range: 0.5 });
  check(precise.status === "completed" && same(move.pos, await here()), "exact move reaches the requested cell");

  // Slow falling leaves several ticks to submit while passing through a cell above the platform.
  child.stdin.write(`effect give @a minecraft:slow_falling 5 0 true\ntp @a ${x+0.5} ${y+3.25} ${z+0.5}\n`);
  const air = await waitFor(p => p.y === y+3);
  const flying = await run("no-midair-arrival", { type: "move_to", pos: air, range: 0.5 });
  check(flying.status === "blocked" && flying.pause_reason === "path_blocked" &&
    flying.completed_steps === 0 && /footing/.test(flying.detail),
    "an unsupported cell crossed in flight cannot complete a move");
  await waitFor(p => p.y === y);
  // A sealed lever is close but no line of sight exists. Opening the front then allows exactly one use.
  const lever = { x: x+2, y, z };
  const block = async (name, pos) => (await call("observe", { scope: "blocks", block_pos: pos,
    radius: 1, vertical_radius: 1, detail: "full", item_filter: "minecraft:" + name })).blocks.blocks
    .find(b => same(b.pos, pos));
  child.stdin.write(`fill ${x+1} ${y} ${z-1} ${x+3} ${y+1} ${z+1} stone\n` +
    `setblock ${x+2} ${y} ${z} lever[face=floor,powered=false]\n`);
  for (let i = 0; i < 40 && !await block("lever", lever); i++) await sleep(50);
  check((await block("lever", lever))?.properties.powered === "false", "sealed lever starts off");
  const use = { type: "use_block", pos: lever, auto_approach: true, empty_hand: true };
  const hidden = await run("hidden-face", use);
  check(hidden.status === "blocked" && hidden.pause_reason === "path_blocked" && hidden.completed_steps === 0 &&
    hidden.receipt.operations.length === 0 &&
    (await block("lever", lever))?.properties.powered === "false", "proximity cannot substitute for a visible face");
  child.stdin.write(`fill ${x+1} ${y} ${z-1} ${x+3} ${y+1} ${z-1} air\n` +
    `fill ${x+1} ${y} ${z} ${x+1} ${y+1} ${z} air\n`);
  for (let i = 0; i < 40 && await block("stone", { x: x+1, y, z }); i++) await sleep(50);
  const initial = await here();
  const visible = await run("visible-face", use);
  check(visible.status === "completed" && same(initial, await here()) &&
    (await block("lever", lever))?.properties.powered === "true",
    "a visible lever in reach is operated without taking a step");
  child.stdin.write("give @a minecraft:cobblestone 1\n");
  const count = async () => (await call("observe", { scope: "inventory", item_filter: "minecraft:cobblestone" }))
    .inventory.reduce((n, item) => n + item.count, 0);
  for (let i = 0; i < 40 && await count() !== 1; i++) await sleep(50);
  check(await count() === 1, "one block ready for placement");
  const placed = await run("vacate-target", { type: "place_block", pos: initial, face: "up",
    item_id: "minecraft:cobblestone", auto_equip: true, auto_approach: true }, 1);
  const final = await here();
  check(placed.status === "completed" && !same(initial, final) && final.y === y &&
    await block("cobblestone", initial) && await count() === 0,
    "standing inside the requested placement cell requires moving out before writing");
  return final;
}
