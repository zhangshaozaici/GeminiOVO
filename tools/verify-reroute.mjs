import { setTimeout as sleep } from "node:timers/promises";

export async function verifyReroute({ call, check, child }) {
  const here = async () => (await call("companion_status")).position;
  const { x, y: base, z } = await here();
  const y = base + 12;
  const at = (dx, dy, dz = 0) => ({ x: x + dx, y: y + dy, z: z + dz });
  const xyz = p => [p.x, p.y, p.z].join(" ");
  const edit = (...commands) => child.stdin.write(commands.join("\n") + "\n");
  const obstruction = at(5, 1), floor = at(5, -1), gap = at(8, -1), target = at(15, 1);
  const read = async (cells = [obstruction, floor, gap, target]) => {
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
    const finish = async () => {
      await until(async () => ["completed", "failed", "blocked", "stopped"].includes((await query()).status));
      const job = await query();
      if (job.job_id !== job_id) throw Error("Changed job after route update");
      return job;
    };
    return { query, finish };
  };

  // More blocked eyes than one tick can probe. Only the far side of the wall
  // exposes the requested face. The wall itself may not be mined.
  const goal = at(3, 11), wall = at(1, 11);
  edit("clear @a", `fill ${xyz(at(-5, 9, -7))} ${xyz(at(7, 9, 7))} bedrock`,
    `fill ${xyz(at(1, 10, -4))} ${xyz(at(1, 13, 4))} bedrock`,
    `setblock ${xyz(goal)} glass`, `tp @a ${x+0.5} ${y+10} ${z+0.5} -90 0`);
  await until(async () => xyz(await here()) === xyz(at(0, 10)) && await read([goal, wall]) === "glass bedrock");
  const initial = await metrics();
  const reach = async (id, pos, disturb) => {
    const approach = await call("plan_submit", { request_id: "stand-" + id,
      steps: [{ id: "reach", type: "break_block", pos, face: "west", auto_approach: true }],
      budget: { max_steps: 1, max_ticks: 300, break_budget: 1, place_budget: 0 } });
    const result = () => call("plan_query", { job_id: approach.job_id });
    if (disturb) await disturb();
    await until(async () => ["completed", "failed", "blocked"].includes((await result()).status));
    return result();
  };
  const oneBreak = job => job.status === "completed" && job.receipt.operations.length === 1 &&
    job.receipt.operations[0].kind === "break_block" && job.receipt.operations[0].effects === "confirmed";
  const done = await reach("behind-screen", goal);
  check(oneBreak(done) && await read([goal, wall]) === "air bedrock" && (await metrics()).searches === initial.searches + 1,
    "one search crosses the occluded stands and breaks only the exposed target");

  const upper = at(7, 11), landing = at(2, 9);
  edit(`fill ${xyz(at(1, 10, -4))} ${xyz(at(1, 13, 4))} air`,
    `setblock ${xyz(upper)} glass`, `tp @a ${x-2.5} ${y+10} ${z+0.5} -90 0`);
  await until(async () => xyz(await here()) === xyz(at(-3, 10)) && await read([upper, landing]) === "glass bedrock");
  const approachBefore = await metrics();
  const lower = await reach("lowered-surface", upper, async () => {
    await until(async () => (await here()).x > x - 3);
    edit(`fill ${xyz(at(1, 9, -2))} ${xyz(at(4, 9, 2))} stone_slab[type=bottom]`);
  });
  check(oneBreak(lower) && await read([upper, landing]) === "air stone_slab" &&
    (await metrics()).replans > approachBefore.replans,
    "lowered collision surface invalidates the distant stand before a confirmed hit");

  edit(`fill ${xyz(at(1, 10, -7))} ${xyz(at(1, 13, 7))} bedrock`,
    `setblock ${xyz(goal)} glass`, `tp @a ${x+0.5} ${y+10} ${z+0.5} -90 0`);
  await until(async () => xyz(await here()) === xyz(at(0, 10)) && await read([goal, wall]) === "glass bedrock");
  await call("protection", { action: "set_zone", name: "stand", min: goal, max: goal });
  const denied = await reach("protected", goal);
  await call("protection", { action: "remove_zone", name: "stand" });
  check(denied.status === "blocked" && denied.receipt.operations.length === 0 &&
    await read([goal, wall]) === "glass bedrock", "a protected target receives no input");

  const remote = { x: 6720, y: 80, z: 6720 };
  const remoteCell = async () => (await call("observe", { scope: "spatial", block_pos: remote })).spatial.cell;
  edit("forceload add 6720 6720");
  await until(async () => (await remoteCell()).status === "known");
  edit("setblock 6720 80 6720 glass");
  await until(async () => (await remoteCell()).block_id === "minecraft:glass");
  edit("forceload remove 6720 6720");
  await until(async () => (await remoteCell()).status === "unloaded");
  const unloaded = await reach("unloaded", remote);
  check(unloaded.status === "failed" && unloaded.receipt.operations.length === 0 &&
    (await remoteCell()).status === "unloaded", "approach never loads a remote target");
  edit("forceload add 6720 6720");
  await until(async () => (await remoteCell()).status === "known");
  check((await remoteCell()).block_id === "minecraft:glass", "the unloaded target survives a reload");
  edit("forceload remove 6720 6720");

  const closed = await metrics();
  const sealed = await reach("sealed", goal);
  check(sealed.status === "blocked" && sealed.receipt.operations.length === 0 &&
    await read([goal, wall]) === "glass bedrock" && (await metrics()).searches === closed.searches + 1,
    "a sealed target leaves the wall and target intact after one exhausted search");

  const before = await metrics();
  const { finish } = await start("missing-floor");
  edit(`setblock ${xyz(floor)} air`);
  const lost = await finish();
  const pos = await here();
  check(lost.status === "blocked" && pos.y === y && pos.x < floor.x && lost.receipt.operations.length === 0 &&
    await read() === "glass air air glass" && await stock() === 1 && lost.block_goals.remaining_break_budget === 2 &&
    lost.block_goals.remaining_place_budget === 1 && lost.block_goals.satisfied === 0 &&
    lost.detail.includes("floor_missing") && lost.detail.includes([floor.x, floor.y, floor.z].join(",")),
    "withdrawn floor blocks clearing before a write and reports the unsafe cell");
  const blocked = await metrics();

  const { finish: finishPaved } = await start("paved");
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
  const { finish: finishHidden } = await start("hidden");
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

  const bypass = await start("bypass");
  await until(async () => await read() === "air bedrock air glass");
  const beforeRevocation = await metrics();
  edit(`fill ${xyz(at(6, 0, 1))} ${xyz(at(10, 1, 1))} air`);
  await call("protection", { action: "set_zone", name: "reroute", min: gap, max: gap });
  const detour = await bypass.finish();
  await call("protection", { action: "remove_zone", name: "reroute" });
  check(detour.status === "completed" && (await here()).x > gap.x && await read() === "air bedrock air air" &&
    await stock() === 1 && detour.receipt.operations.map(op => op.kind).join() === "path_clear,break_block" &&
    detour.block_goals.remaining_break_budget === 0 && detour.block_goals.remaining_place_budget === 1 &&
    (await metrics()).replans > beforeRevocation.replans,
    "a newly protected gap sends the same job through the open side passage without a placement");

  const interrupted = await start("resume");
  await until(async () => await read() === "air bedrock air glass");
  const urgent = await call("plan_submit", { request_id: "reroute-urgent", priority: "preempt",
    steps: [{ id: "pause", type: "wait", ticks: 24 }], budget: { max_steps: 1, max_ticks: 60 } });
  await until(async () => (await interrupted.query()).status === "queued");
  const next = at(9, -1);
  edit(`setblock ${xyz(gap)} stone`, `setblock ${xyz(next)} air`);
  const resumed = await interrupted.finish();
  const entries = (await call("observe", { scope: "spatial", job_id: resumed.job_id })).spatial.entries;
  check((await call("plan_query", { job_id: urgent.job_id })).status === "completed" &&
    resumed.status === "completed" && await read() === "air bedrock stone air" && await read([next]) === "dirt" &&
    resumed.receipt.operations.map(op => op.kind).join() === "path_clear,path_scaffold,break_block" &&
    resumed.receipt.operations.every((op, i) => op.effects === "confirmed" &&
      entries.some(e => e.op_id === op.op_id && xyz(e.pos) === xyz([obstruction, next, target][i]))) &&
    await stock() === 0 && resumed.block_goals.remaining_break_budget === 0 &&
    resumed.block_goals.remaining_place_budget === 0 && (await here()).x > next.x,
    "preemption retains the first debit and the original job bridges only the new gap");

  const stopped = await start("stop");
  await until(async () => await read() === "air bedrock air glass");
  await call("stop");
  const old = await stopped.finish();
  const fresh = await call("plan_submit", { request_id: "reroute-fresh", wait_s: 5,
    steps: [{ id: "turn", type: "look_at", pos: at(0, 1) }] });
  check(old.status === "stopped" && old.receipt.operations.map(op => op.kind).join() === "path_clear" &&
    old.block_goals.remaining_break_budget === 1 && old.block_goals.remaining_place_budget === 1 &&
    fresh.status === "completed" && fresh.job_id !== old.job_id && await read() === "air bedrock air glass" &&
    await stock() === 1, "stop after clearing permits a new request and cancels the old approach");
  return async () => {
    const { spatial } = await call("observe", { scope: "spatial", job_id: old.job_id });
    check(!(await call("companion_status")).active_job_id && await read() === "air bedrock air glass" &&
      await stock() === 1 && spatial.entries.length === 1 && spatial.entries[0].op_id === old.receipt.operations[0].op_id,
      "restart preserves the verified clear and never resumes the interrupted bridge");
  };
}
