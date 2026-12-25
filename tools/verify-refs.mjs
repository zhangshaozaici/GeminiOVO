import { setTimeout as sleep } from "node:timers/promises";

export async function verifyRefs({ call: rpc, check, command }) {
  const counts = { plan_submit: 0, observe: 0 };
  const call = (name, args) => {
    if (name in counts) counts[name]++;
    return rpc(name, args);
  };
  const { x, y: base, z } = (await call("companion_status")).position;
  const y = base + 15;
  const cells = [-2, -1, 0, 1, 2].map(dx => ({ x: x + dx, y, z: z - 2 }));
  const key = p => [p.x, p.y, p.z].join(" ");
  const log = "minecraft:acacia_log";
  const place = { type: "place_block", item_id: log, ensure: true, face: "up", auto_equip: true };
  const inventory = async () => (await call("observe", { scope: "inventory", item_filter: log }))
    .inventory.reduce((n, stack) => n + stack.count, 0);
  const read = async (points = cells) => {
    const { containers } = await call("observe", { scope: "container", block_positions: points });
    if (containers.length !== points.length || containers.some((c, i) => c.access !== "allowed" || key(c.pos) !== key(points[i]))) {
      throw Error("Missing reference fixture evidence");
    }
    return containers.map(c => c.block_id === "minecraft:air" ? "." : c.block_id === log ? "#" :
      c.block_id === "minecraft:dirt" ? "x" : "?").join("");
  };
  const request = (id, for_each_pos, action = place) => ({ request_id: "ref-" + id, wait_s: 12, compact: true,
    steps: [{ id: "row", for_each_pos, body_steps: [action] }],
    budget: { max_steps: 4, max_ticks: 200, break_budget: 0, place_budget: 4 } });
  command("fill " + [x-3, y-1, z-3, x+3, y-1, z+2].join(" ") + " stone");
  command("tp @a " + [x+0.5, y, z+0.5].join(" "));
  command("setblock " + key(cells[1]) + " " + log);
  command("setblock " + key(cells[3]) + " minecraft:dirt");
  command("clear @a " + log);
  command("give @a " + log + " 4");
  for (let i = 0; i < 40 && (await read() !== ".#.x." || await inventory() !== 4); i++) await sleep(100);
  check((await call("companion_status")).position.y === y && await read() === ".#.x." && await inventory() === 4,
    "pre-filled target, gap, conflict and untouched tail");
  const partial = await call("plan_submit", request("partial", { origin: cells[0], layers: [["##.##"]] }));
  const row = partial.brief_state.job.position_sets?.row;
  check(partial.status === "failed" && await read() === "##.x." && await inventory() === 3,
    "one real placement, one match, conflict stops the batch");
  check(row?.ref && row.targets === 4 && row.satisfied === 2 && row.written === 1,
    "compact reply publishes original, satisfied and companion-written sets");
  const { ref } = row;
  const points = [cells[0], cells[1], cells[3], cells[4]];
  const facts = async result => (await call("plan_query", { job_id: result.job_id })).block_goals;
  const ordered = (report, expected) => report.targets.length === expected.length &&
    report.targets.every((target, i) => key(target.pos) === key(expected[i]) && target.step_id === "row_" + (i + 1) + "_1");
  const own = await call("plan_submit", request("own", { ref, select: "written" }));
  check(own.status === "completed" && ordered(await facts(own), [cells[0]]) && await inventory() === 3,
    "direct write selection excludes the pre-filled and unattempted cells");
  command("setblock " + key(cells[1]) + " minecraft:dirt");
  for (let i = 0; i < 40 && await read() !== "#x.x."; i++) await sleep(100);
  check(await read() === "#x.x.", "one previously satisfied target changed externally");
  const again = request("again", { ref, select: "satisfied" });
  const conflict = await call("plan_submit", again);
  const changed = await facts(conflict);
  check(conflict.status === "failed" && ordered(changed, cells.slice(0, 2)) && changed.targets[0].status === "satisfied" &&
    changed.targets[1].status === "conflict" && changed.targets[1].actual_block === "minecraft:dirt" &&
    changed.written === 0 && changed.remaining_place_budget === 4 && await read() === "#x.x." && await inventory() === 3,
    "a historical match cannot authorize replacement or a duplicate write");
  const shifted = cells.map(p => ({ ...p, z: p.z + 1 }));
  const reset = async () => {
    command("fill " + key(shifted[0]) + " " + key(shifted[4]) + " air");
    command("clear @a " + log);
    command("give @a " + log + " 4");
    for (let i = 0; i < 40 && (await read(shifted) !== "....." || await inventory() !== 4); i++) await sleep(100);
    check(await read(shifted) === "....." && await inventory() === 4, "clear offset row and supply four logs");
  };
  const expected = points.map(p => ({ ...p, z: p.z + 1 }));
  for (const args of [request("offset", { ref, select: "targets", offset: [0, 0, 1] }), request("listed", expected)]) {
    await reset();
    const start = { ...counts };
    const result = await call("plan_submit", args);
    const driven = { ...counts };
    const placed = await facts(result);
    const { spatial } = await call("observe", { scope: "spatial", job_id: result.job_id });
    check(result.status === "completed" && ordered(placed, expected) && placed.written === 4 &&
      placed.remaining_place_budget === 0 && spatial.entries.length === 4 && !spatial.truncated &&
      spatial.entries.reverse().every((op, i) => op.op_id === placed.targets[i].op_id && key(op.pos) === key(expected[i])) &&
      await read(shifted) === "##.##" && await inventory() === 0, "same ordered placements and untouched gap " + args.request_id,
      { submissions: driven.plan_submit - start.plan_submit, bytes: Buffer.byteLength(JSON.stringify(args)),
        additionalTargetObservations: driven.observe - start.observe, evidenceObservations: counts.observe - driven.observe });
  }
  const reject = async (args, code) => {
    try { await call("plan_submit", args); }
    catch (error) {
      if (error.message !== "plan_submit rejected " + code) throw error;
      check(!(await call("companion_status")).active_job_id && await inventory() === 4, "reject before admission " + args.request_id);
      return;
    }
    throw Error("Unexpected acceptance of " + args.request_id);
  };
  await reset();
  const protect = async point => call("protection", { action: point ? "set_zone" : "remove_zone",
    name: "refs", min: point, max: point });
  const offset = { ref, select: "targets", offset: [0, 0, 1] };
  const hidden = request("hidden", [cells[0]], { ...place, expect_state: { axis: "z" } });
  const failed = await call("plan_submit", hidden);
  const initial = failed.brief_state.job;
  check(initial.status === "failed" && initial.block_goals.differences[0].actual_state.axis === "y",
    "an observable axis conflict is reported before revocation");
  await protect(cells[0]);
  const replayHidden = await call("plan_submit", hidden);
  const waited = await call("get_events", { after: failed.cursor, wait_mode: "attention", wait_s: 0,
    summary: true, brief_state: true, compact: true, job_id: failed.job_id });
  for (const job of [await call("plan_query", { job_id: failed.job_id }),
    await call("plan_query", { request_id: hidden.request_id, detail: "summary" }),
    replayHidden.brief_state.job, waited.brief_state.job]) {
    check(job.job_id === failed.job_id && job.status === "failed" && job.unreadable === true &&
      !job.position_sets && !job.block_goals && !job.step_input && !JSON.stringify(job).includes(log),
      "revoked task retains status but exposes no cell, properties or references");
  }
  await protect();
  await protect(cells[4]);
  await reject(request("private-source", offset), "POSITION_REF_FORBIDDEN");
  const repeated = await call("plan_submit", { ...request("offset", offset), wait_s: 0 });
  check(repeated.deduplicated && repeated.job_id === (await call("plan_query", { request_id: "ref-offset" })).job_id &&
    await read(shifted) === ".....", "replay cannot repeat a write after source permission changes");
  await protect(shifted[4]);
  await reject(request("private-target", offset), "INVALID_PARAMS");
  await protect();
  await reject(request("stale", { ...offset, ref: ref + "-other-version" }), "POSITION_REF_EXPIRED");
  await reject(request("overflow", { ...offset, offset: [0, 600, 0] }), "INVALID_PARAMS");
  await reject(request("empty", { ref: own.brief_state.job.position_sets.row.ref, select: "written" }), "INVALID_PARAMS");
  check(await read(shifted) === ".....", "no prefix from rejected references");
  const short = request("short", expected);
  short.budget.place_budget = 0;
  const paused = await call("plan_submit", short);
  const old = paused.brief_state.job.position_sets.row;
  check(paused.status === "paused" && old.targets === 4 && !old.written, "budget-limited source published without spending");
  const look = { type: "look_at" };
  const prior = { ref: old.ref, select: "targets" };
  const consume = request("consume", prior, look);
  const accepted = await call("plan_submit", consume);
  check(accepted.status === "completed" && accepted.brief_state.job.completed_steps === 4,
    "reuse the published version for a different action");
  const edited = await call("plan_modify", { job_id: paused.job_id, expected_rev: paused.plan_rev,
    tail_steps: [{ type: "look_at", id: "replacement", pos: cells[2] }] });
  check(edited.plan_rev > paused.plan_rev, "source tail has a different plan revision");
  const revised = await call("plan_query", { job_id: paused.job_id });
  check(revised.plan_rev === edited.plan_rev && !revised.position_sets && !revised.block_goals && !revised.step_input,
    "the new revision no longer advertises unattempted goals from the replaced tail");
  await reject(request("stale-version", prior, look), "POSITION_REF_EXPIRED");
  const replay = await call("plan_submit", { ...consume, wait_s: 0 });
  check(replay.deduplicated && replay.job_id === accepted.job_id, "old request replay survives source expiry");
  await reject(request("consume", { ...prior, offset: [0, 0, 1] }, look), "REQUEST_CONFLICT");
  command("clear @a " + log);

  // Separate elevated platform. One gap forces a support before the same job can reach the row.
  const high = y + 15;
  const bridge = { x, y: high - 1, z: z - 2 };
  const upper = [-1, 0, 1].map(dx => ({ x: x + dx, y: high, z: z - 4 }));
  const stone = "minecraft:cobblestone";
  const supports = async () => (await call("observe", { scope: "inventory", item_filter: stone }))
    .inventory.reduce((n, stack) => n + stack.count, 0);
  command("fill " + [x-1, high-1, z-1, x+1, high-1, z+1].join(" ") + " stone");
  command("fill " + [x-1, high-1, z-4, x+1, high-1, z-3].join(" ") + " stone");
  command("setblock " + key(upper[1]) + " " + log);
  command("setblock " + key(upper[2]) + " dirt");
  command("tp @a " + [x+0.5, high, z+0.5].join(" "));
  command("clear @a " + stone);
  command("give @a " + stone + " 1");
  command("give @a " + log + " 1");
  for (let i = 0; i < 40 && (await supports() !== 1 || await inventory() !== 1 || await read(upper) !== ".#x"); i++) await sleep(100);
  check(await supports() === 1 && await inventory() === 1 && await read(upper) === ".#x" && await read([bridge]) === ".",
    "separate one-block navigation allowance and pre-filled partial row");
  const mixed = request("support", upper);
  mixed.steps.unshift({ id: "cross", for_each_pos: [{ ...bridge, y: high }],
    body_steps: [{ type: "move_to", range: 0.5, allow_place: true }] });
  mixed.budget.place_budget = 2;
  mixed.budget.max_ticks = 300;
  mixed.wait_s = 18;
  const moved = await call("plan_submit", mixed);
  const { position_sets, block_goals } = moved.brief_state.job;
  const { spatial } = await call("observe", { scope: "spatial", job_id: moved.job_id });
  check(moved.status === "failed" && position_sets.cross.targets === 1 && position_sets.cross.written === 0 &&
    position_sets.row.targets === 3 && position_sets.row.satisfied === 2 && position_sets.row.written === 1 &&
    block_goals?.remaining_place_budget === 0 && spatial.entries.length === 2 &&
    spatial.entries.some(op => op.purpose === "bridge" && op.after.block_id === stone && key(op.pos) === key(bridge)) &&
    spatial.entries.some(op => op.purpose === "target" && op.after.block_id === log && key(op.pos) === key(upper[0])) &&
    await supports() === 0 && await inventory() === 0 && await read(upper) === "##x",
    "navigation support consumes one placement without changing either batch's target or write set");
  command("tp @a " + [x+0.5, base, z+0.5].join(" "));
  command("fill " + [x-3, y-1, z-3, x+3, y, z+2].join(" ") + " air");
  command("fill " + [x-1, high-1, z-4, x+1, high, z+1].join(" ") + " air");
  for (let i = 0; i < 40 && (await call("companion_status")).position.y !== base; i++) await sleep(100);
  check((await call("companion_status")).position.y === base && await read(upper) === "...", "reference fixture restored");
}
