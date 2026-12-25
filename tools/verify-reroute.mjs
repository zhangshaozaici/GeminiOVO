import { setTimeout as sleep } from "node:timers/promises";

export async function verifyReroute({ call, check, child }) {
  const here = async () => (await call("companion_status")).position;
  const { x, y: base, z } = await here();
  const y = base + 12;
  const at = (dx, dy, dz = 0) => ({ x: x + dx, y: y + dy, z: z + dz });
  const xyz = p => [p.x, p.y, p.z].join(" ");
  const edit = (...commands) => child.stdin.write(commands.join("\n") + "\n");
  const obstruction = at(5, 1), floor = at(5, -1), gap = at(8, -1), target = at(15, 1);
  const read = async () => {
    const cells = [obstruction, floor, gap, target];
    const { containers } = await call("observe", { scope: "container", block_positions: cells });
    return cells.map((pos, i) => {
      const cell = containers[i];
      if (cell.access !== "allowed" || xyz(cell.pos) !== xyz(pos)) throw Error("Unreadable route cell");
      return cell.block_id.replace(/^minecraft:/, "");
    }).join(" ");
  };
  const stock = async () => (await call("observe", { scope: "inventory", item_filter: "minecraft:dirt" }))
    .inventory.reduce((sum, item) => sum + item.count, 0);
  const metrics = async () => (await call("companion_status", { include_metrics: true })).metrics.navigation;
  const until = async predicate => {
    for (let i = 0; i < 240; i++) {
      if (await predicate()) return;
      await sleep(50);
    }
    throw Error("Route did not settle");
  };
  const start = async id => {
    edit("clear @a",
      `fill ${x-1} ${y-1} ${z-1} ${x+16} ${y+2} ${z+1} bedrock`,
      `fill ${x} ${y} ${z} ${x+15} ${y+1} ${z} air`,
      `setblock ${xyz(obstruction)} glass`, `setblock ${xyz(gap)} air`, `setblock ${xyz(target)} glass`,
      `tp @a ${x+0.5} ${y} ${z+0.5} -90 0`,
      "item replace entity @a weapon.mainhand with minecraft:iron_pickaxe",
      "item replace entity @a inventory.0 with minecraft:dirt 1");
    await until(async () => xyz(await here()) === xyz(at(0, 0)) && await stock() === 1 &&
      await read() === "glass bedrock air glass");
    const { job_id } = await call("plan_submit", { request_id: "reroute-" + id,
      steps: [{ id, type: "break_block", pos: target, face: "west", ensure: true,
        auto_approach: true, allow_clear: true, allow_place: true }],
      budget: { max_steps: 1, max_ticks: 320, break_budget: 2, place_budget: 1 } });
    const query = () => call("plan_query", { job_id });
    await until(async () => (await here()).x > x);
    return async () => {
      await until(async () => ["completed", "failed", "blocked", "stopped"].includes((await query()).status));
      const job = await query();
      if (job.job_id !== job_id) throw Error("Changed job after route update");
      return job;
    };
  };

  const before = await metrics();
  const finish = await start("missing-floor");
  edit(`setblock ${xyz(floor)} air`);
  const lost = await finish();
  const pos = await here();
  check(lost.status === "blocked" && pos.y === y && pos.x < floor.x && lost.receipt.operations.length === 0 &&
    await read() === "glass air air glass" && await stock() === 1 && lost.block_goals.remaining_break_budget === 2 &&
    lost.block_goals.remaining_place_budget === 1 && lost.block_goals.satisfied === 0 &&
    lost.detail.includes("floor_missing") && lost.detail.includes([floor.x, floor.y, floor.z].join(",")),
    "withdrawn floor blocks clearing before a write and reports the unsafe cell");
  const blocked = await metrics();

  const finishPaved = await start("paved");
  await until(async () => await read() === "air bedrock air glass");
  edit(`setblock ${xyz(gap)} stone`, `setblock ${xyz(at(1, 3, 10))} stone`);
  const paved = await finishPaved();
  const after = await metrics();
  check(paved.status === "completed" && await read() === "air bedrock stone air" && await stock() === 1 &&
    paved.receipt.operations.map(op => op.kind).join() === "path_clear,break_block" &&
    paved.block_goals.remaining_break_budget === 0 && paved.block_goals.remaining_place_budget === 1 &&
    paved.block_goals.written === 1 && (await here()).x > gap.x,
    "an ally supplies the missing floor after clearing without being charged or credited to the job");
  check(blocked?.replans > before?.replans && after.searches > blocked.searches && after.replans === blocked.replans,
    "only the unsafe route needs a new search, a paved floor and distant edit preserve the route",
    { missing: blocked.replans - before.replans, paved: after.replans - blocked.replans });

  // The obstruction is outside the walkable prefix, on the final sight line.
  const finishHidden = await start("hidden");
  await until(async () => await read() === "air bedrock air glass");
  const planned = await metrics();
  const screen = at(14, 1);
  edit(`setblock ${xyz(screen)} bedrock`);
  const hidden = await finishHidden();
  check(hidden.status === "blocked" && await read() === "air bedrock air glass" && await stock() === 1 &&
    hidden.receipt.operations.map(op => op.kind).join() === "path_clear" &&
    hidden.block_goals.remaining_break_budget === 1 && hidden.block_goals.remaining_place_budget === 1 &&
    hidden.block_goals.written === 0 && hidden.detail.includes([screen.x, screen.y, screen.z].join(",")) &&
    planned.estimate?.places === 1 && planned.estimate.breaks === 1 && (await here()).x < gap.x,
    "the planned bridge stays unspent if the interaction face is covered after clearing");
  return here();
}
