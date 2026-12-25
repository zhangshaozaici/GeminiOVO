import { setTimeout as sleep } from "node:timers/promises";

export async function verifyMixed({ call, check, child }) {
  const here = async () => (await call("companion_status")).position;
  const { x, y: base, z } = await here();
  const y = base + 12;
  const at = (dx, dy) => ({ x: x + dx, y: y + dy, z });
  const coords = p => [p.x, p.y, p.z].join(" ");
  const command = (...lines) => child.stdin.write(lines.join("\n") + "\n");
  const obstruction = at(2, 1), bridge = at(4, -1), target = at(11, 1);
  const cells = [obstruction, bridge, target, at(12, 1)];
  const read = async () => {
    const { containers } = await call("observe", { scope: "container", block_positions: cells });
    return cells.map((p, i) => {
      const c = containers[i];
      if (c.access !== "allowed" || coords(c.pos) !== coords(p)) throw Error("Unreadable mixed route");
      return c.block_id.replace(/^minecraft:/, "");
    }).join(" ");
  };
  const count = async name => (await call("observe", { scope: "inventory", item_filter: "minecraft:" + name }))
    .inventory.reduce((sum, entry) => sum + entry.count, 0);
  const until = async predicate => {
    for (let i = 0; i < 120; i++) {
      if (await predicate()) return;
      await sleep(50);
    }
    throw Error("Mixed route did not settle");
  };
  const reset = async (placing = false) => {
    // A two-block tunnel, a head obstruction, a deep hole and an existing far bank.
    command("clear @a",
      `fill ${x-1} ${y-1} ${z-1} ${x+12} ${y+2} ${z+1} bedrock`,
      `fill ${x} ${y} ${z} ${x+11} ${y+1} ${z} air`,
      `setblock ${coords(obstruction)} glass`,
      `setblock ${coords(bridge)} air`,
      `setblock ${coords(target)} ${placing ? "air" : "glass"}`,
      `tp @a ${x+0.5} ${y} ${z+0.5} -90 0`,
      "item replace entity @a weapon.mainhand with minecraft:" + (placing ? "cobblestone" : "iron_pickaxe"),
      "item replace entity @a inventory.0 with minecraft:dirt 1");
    await until(async () => coords(await here()) === coords(at(0, 0)) && await count("dirt") === 1 &&
      await read() === (placing ? "glass air air bedrock" : "glass air glass bedrock"));
  };
  const args = (id, step, breaks, places, wait_s = 15) => ({
    request_id: "mixed-" + id, wait_s, steps: [{ id, ...step }],
    budget: { max_steps: 1, max_ticks: 260, break_budget: breaks, place_budget: places }
  });
  const query = async ({ job_id }) => call("plan_query", { job_id });
  const both = { allow_clear: true, allow_place: true };
  const dig = { type: "break_block", pos: target, face: "west", ensure: true, auto_approach: true };
  const place = { type: "place_block", pos: target, face: "west", item_id: "minecraft:cobblestone",
    ensure: true, auto_approach: true };
  const submit = async params => query(await call("plan_submit", params));
  const history = async job => {
    const { spatial } = await call("observe", { scope: "spatial", job_id: job.job_id });
    const purposes = ["clear", "bridge", "target"];
    const edits = job.receipt.operations.filter(op => op.kind !== "select_hotbar");
    check(!spatial.truncated && !spatial.unreadable && spatial.entries.length === 3 &&
      edits.length === 3 && edits.every((op, i) => spatial.entries.some(e => e.op_id === op.op_id &&
        e.source === op.kind && e.purpose === purposes[i] && e.step_id === op.step_id &&
        e.tick === op.settled_at_tick && coords(e.pos) === coords(cells[i]))),
      "each change is attributed to the right position and operation for " + edits[2].kind);
  };
  const blocked = async (id, step, breaks, places, protectedCell) => {
    if (protectedCell) await call("protection", { action: "set_zone", name: "mixed", min: protectedCell, max: protectedCell });
    const denied = await submit(args(id, step, breaks, places));
    if (protectedCell) await call("protection", { action: "remove_zone", name: "mixed" });
    const cellsBefore = step.type === "place_block" ? "glass air air bedrock" : "glass air glass bedrock";
    check(denied.status === "blocked" && denied.receipt.operations.length === 0 &&
      denied.block_goals.remaining_break_budget === breaks && denied.block_goals.remaining_place_budget === places &&
      coords(await here()) === coords(at(0, 0)) && await count("dirt") === 1 && await read() === cellsBefore,
      id + " preserves the path, target and budgets");
  };
  await reset();
  await blocked("walk-only", dig, 2, 1);
  await blocked("clear-only", { ...dig, allow_clear: true }, 2, 1);
  await blocked("place-only", { ...dig, allow_place: true }, 2, 1);
  await blocked("reserved-break", { ...dig, ...both }, 1, 1);
  await blocked("protected-obstacle", { ...dig, ...both }, 2, 1, obstruction);
  await blocked("protected-gap", { ...dig, ...both }, 2, 1, bridge);
  const request = args("dig", { ...dig, ...both }, 2, 1);
  const job = await submit(request);
  const ops = job.receipt.operations;
  check(job.status === "completed" && (await here()).x >= x + 5 && await read() === "air dirt air bedrock" &&
    await count("dirt") === 0 && job.block_goals.remaining_break_budget === 0 &&
    job.block_goals.remaining_place_budget === 0 && job.block_goals.written === 1,
    "one interaction clears, bridges and breaks the target with exact allowances",
    { operations: ops.map(op => op.kind), breakLeft: job.block_goals.remaining_break_budget,
      placeLeft: job.block_goals.remaining_place_budget });
  check(ops.map(op => op.kind).join() === "path_clear,path_scaffold,break_block" &&
    ops.every((op, i) => op.effects === "confirmed" && (!i || op.issued_at_tick > ops[i-1].settled_at_tick)),
    "path and target operations settle separately");
  await history(job);
  const hand = (await call("get_events", { brief_state: true, summary: true })).brief_state.main_hand;
  const replay = await submit(request);
  check(hand?.item_id === "minecraft:iron_pickaxe" && replay.job_id === job.job_id &&
    replay.receipt.operations.length === 3 && await read() === "air dirt air bedrock",
    "scaffolding restores the original tool and replay retains the three operations");

  await reset(true);
  await blocked("reserved-placement", { ...place, ...both }, 1, 1);
  await blocked("no-clear", { ...place, ...both, allow_clear: false }, 1, 2);
  const built = await submit(args("place", { ...place, ...both }, 1, 2));
  check(built.status === "completed" && (await here()).x >= x + 5 && await read() === "air dirt cobblestone bedrock" &&
    await count("dirt") === 0 && await count("cobblestone") === 0 && built.block_goals.remaining_break_budget === 0 &&
    built.block_goals.remaining_place_budget === 0 && built.block_goals.written === 1 &&
    built.receipt.operations.map(op => op.kind).join() === "path_clear,path_scaffold,place_block" &&
    built.receipt.operations.every(op => op.effects === "confirmed"),
    "placement uses the requested block and charges the bridge separately");
  await history(built);

  // Revoke one past route edit at a time. The destination is still authorized.
  for (const [index, cell] of [obstruction, bridge].entries()) {
    const original = built.receipt.operations[index];
    check(original.detail && original.effects === "confirmed", "readable route operation before revocation " + original.kind);
    await call("protection", { action: "set_zone", name: "mixed", min: cell, max: cell });
    const current = await call("plan_query", { job_id: built.job_id, detail: "full" });
    const hidden = current.receipt.operations[index];
    check(hidden.op_id === original.op_id && hidden.effects === "confirmed" && !("detail" in hidden) &&
      !("item_id" in hidden) && !JSON.stringify(current).includes([cell.x, cell.y, cell.z].join(",")),
      "revoked route cell leaves no block description or coordinates in the job " + original.kind);
    const summary = await call("plan_query", { job_id: built.job_id, detail: "summary" });
    check(current.status === "completed" && current.receipt_version === built.receipt_version &&
      current.receipt.operations[2].detail === built.receipt.operations[2].detail &&
      current.block_goals.targets[0].actual_block === "minecraft:cobblestone" &&
      coords(current.block_goals.targets[0].pos) === coords(target) && summary.block_goals.satisfied === 1 &&
      current.remaining_break_budget === 0 && current.remaining_place_budget === 0 &&
      summary.navigation.path_clear === 1 && summary.navigation.path_scaffold === 1,
      "revoking a route cell retains destination evidence and both charges " + original.kind);
    await call("protection", { action: "remove_zone", name: "mixed" });
    check((await query(built)).receipt.operations[index].detail === original.detail,
      "reauthorized route cell reads the original evidence " + original.kind);
  }

  await reset();
  const walk = { type: "move_to", pos: at(8, 0), range: 0.45 };
  const unchanged = await submit(args("walk", walk, 1, 1));
  check(unchanged.status === "blocked" && unchanged.receipt.operations.length === 0 &&
    await read() === "glass air glass bedrock", "movement also requires explicit grants");
  const moved = await submit(args("move", { ...walk, ...both }, 1, 1));
  check(moved.status === "completed" && coords(await here()) === coords(walk.pos) &&
    moved.receipt.operations.map(op => op.kind).join() === "path_clear,path_scaffold" &&
    await count("dirt") === 0 && await read() === "air dirt glass bedrock",
    "ordinary movement uses the same two edits and leaves the distant target untouched");

  await reset();
  command(`setblock ${coords(target)} lever[face=wall,facing=west,powered=false]`);
  const lever = async () => (await call("observe", { scope: "blocks", block_pos: target, radius: 1,
    vertical_radius: 1, item_filter: "minecraft:lever", detail: "full" })).blocks.blocks
    .find(b => coords(b.pos) === coords(target))?.properties.powered;
  await until(async () => await lever() === "false");
  const clicked = await submit(args("click", { type: "use_block", pos: target,
    auto_approach: true, empty_hand: true, ...both }, 1, 1));
  check(clicked.status === "completed" && (await here()).x >= x + 5 && await lever() === "true" &&
    clicked.receipt.operations.map(op => op.kind).join() === "path_clear,path_scaffold,select_hotbar,use_block" &&
    clicked.receipt.operations.every(op => op.effects === "confirmed") && await count("iron_pickaxe") === 1 &&
    await count("dirt") === 0 && await read() === "air dirt lever bedrock",
    "a single empty-hand click uses both route grants and keeps the wall attachment");
  await history(clicked);

  await reset();
  const resume = await call("plan_submit", args("resume", { ...dig, ...both }, 2, 1, 0));
  await until(async () => await read() === "air air glass bedrock");
  const urgent = await call("plan_submit", { request_id: "mixed-urgent", priority: "preempt",
    steps: [{ id: "pause", type: "wait", ticks: 12 }], budget: { max_steps: 1, max_ticks: 60 } });
  await until(async () => (await query(resume)).status === "queued");
  check((await query(resume)).receipt.operations.length === 1 && await read() === "air air glass bedrock",
    "an urgent job suspends the original interaction after clearing");
  await until(async () => (await query(resume)).status === "completed");
  const resumed = await query(resume);
  check((await query(urgent)).status === "completed" && await read() === "air dirt air bedrock" &&
    resumed.receipt.operations.map(op => op.kind).join() === "path_clear,path_scaffold,break_block" &&
    resumed.block_goals.remaining_break_budget === 0 && resumed.block_goals.remaining_place_budget === 0,
    "the original job continues with one debit for each change");

  await reset();
  const stopRequest = args("interrupt", { ...dig, ...both }, 2, 1, 0);
  const interrupt = await call("plan_submit", stopRequest);
  await until(async () => await read() === "air air glass bedrock");
  await call("stop");
  const retried = await submit(stopRequest);
  await sleep(600);
  const stopped = await query(interrupt);
  check(stopped.status === "stopped" && retried.job_id === stopped.job_id &&
    stopped.receipt.operations.map(op => op.kind).join() === "path_clear" &&
    stopped.block_goals.remaining_break_budget === 1 && stopped.block_goals.remaining_place_budget === 1 &&
    await count("dirt") === 1 && await read() === "air air glass bedrock",
    "stop and duplicate submission retain only the issued clear");
  const fresh = await submit(args("fresh", { ...dig, allow_place: true }, 1, 1));
  check(fresh.status === "completed" && fresh.job_id !== stopped.job_id &&
    fresh.receipt.operations.map(op => op.kind).join() === "path_scaffold,break_block" &&
    await read() === "air dirt air bedrock", "a fresh request uses the existing opening");
  return here();
}
