import { setTimeout as sleep } from "node:timers/promises";

export async function verifyPositions({ call, check, command }) {
  const { x, y, z } = (await call("companion_status")).position;
  const origin = { x: x - 1, y, z: z - 2 };
  const cells = [origin, { x, y, z: z - 2 }, { x: x + 1, y, z: z - 2 }];
  const key = p => [p.x, p.y, p.z].join(" ");
  const log = "minecraft:spruce_log";
  const place = { type: "place_block", item_id: log, face: "up", expect_state: { axis: "y" }, auto_equip: true };
  const inventory = async () => (await call("observe", { scope: "inventory", item_filter: log }))
    .inventory.reduce((n, stack) => n + stack.count, 0);
  const read = async () => {
    const { containers } = await call("observe", { scope: "container", block_positions: cells });
    if (containers.length !== cells.length || containers.some((c, i) => c.access !== "allowed" || key(c.pos) !== key(cells[i]))) {
      throw Error("Missing positional fixture evidence");
    }
    return containers.map(c => c.block_id === "minecraft:air" ? "." : c.block_id === log ? "#" : "?").join("");
  };
  const reset = async count => {
    command("fill " + key(origin) + " " + key(cells[2]) + " air");
    command("clear @a " + log);
    if (count) command("give @a " + log + " " + count);
    for (let i = 0; i < 40 && (await inventory() !== count || await read() !== "..."); i++) await sleep(100);
    check(await inventory() === count && await read() === "...", "clear three cells and start with " + count + " logs");
  };
  const batch = (for_each_pos, action = place, id = "area") => ({ id, for_each_pos, body_steps: [action] });
  const request = (id, steps) => ({ request_id: "positions-" + id, wait_s: 12, compact: true, steps,
    budget: { max_steps: 3, max_ticks: 200, break_budget: 0, place_budget: 3 } });
  const reject = async (args, code) => {
    let rejected = false;
    try { await call("plan_submit", args); }
    catch (e) {
      if (e.message !== "plan_submit rejected " + code) throw e;
      rejected = true;
    }
    check(rejected && await read() === "..." && await inventory() === 3 &&
      !(await call("companion_status")).active_job_id, "reject whole batch without prefix " + args.request_id);
  };
  await reset(3);
  await reject(request("height", [batch({ origin, offsets: [[0, 0, 0], [1, 600, 0]] })]), "INVALID_PARAMS");
  const box = { origin, size: [3, 1, 1] };
  const protect = async enabled => call("protection", { action: enabled ? "set_zone" : "remove_zone",
    name: "positions", min: cells[2], max: cells[2] });
  await protect(true);
  const readOnly = await call("plan_submit", request("look", [batch(box, { type: "look_at" })]));
  check(readOnly.status === "completed" && readOnly.brief_state.job.completed_steps === 3,
    "modification protection allows looking at all three positions");
  await reject(request("protected", [batch(box)]), "INVALID_PARAMS");
  await protect(false);
  const badBudget = request("budget-invalid", [batch(box)]);
  badBudget.budget.place_budget = 4294967297;
  await reject(badBudget, "INVALID_PARAMS");
  const pattern = { origin, layers: [["#.#"]] };
  const endpoints = [cells[0], cells[2]];
  const lengths = args => Buffer.byteLength(JSON.stringify(args));
  const scan = async item_filter => {
    const { blocks } = await call("observe", { scope: "blocks", block_pos: cells[1], radius: 2, vertical_radius: 1,
      detail: "full", item_filter, limit: 64 });
    if (blocks.truncated || blocks.skipped_protected || blocks.skipped_unloaded_chunks) throw Error("Incomplete position scan");
    return cells.map(p => blocks.blocks.find(b => key(b.pos) === key(p))?.properties);
  };
  for (const [id, layout] of [
    ["list", endpoints],
    ["line", { start: origin, stride: { x: 2, y: 0, z: 0 }, count: 2 }],
    ["mask", pattern],
    ["offsets", { origin: cells[1], offsets: [[-1, 0, 0], [1, 0, 0]] }]
  ]) {
    await reset(3);
    const args = request(id, [batch(layout)]);
    const result = await call("plan_submit", args);
    const job = await call("plan_query", { job_id: result.job_id });
    const { spatial } = await call("observe", { scope: "spatial", job_id: result.job_id });
    const writes = job.receipt.operations.filter(op => op.kind === "place_block");
    check(result.status === "completed" && job.completed_steps === 2 && writes.length === 2 &&
      !spatial.truncated && !spatial.unreadable && spatial.entries.length === 2 &&
      writes.every((op, i) => op.effects === "confirmed" && op.step_id === "area_" + (i + 1) + "_1" &&
        spatial.entries.some(e => e.op_id === op.op_id && key(e.pos) === key(endpoints[i]))) &&
      await read() === "#.#" && (await scan(log)).map(p => p?.axis ?? ".").join("") === "y.y" &&
      await inventory() === 1, "two upright placements in order preserving middle gap " + id,
      { submissions: 1, bytes: lengths(args), writes: writes.length });
    await protect(true);
    const retry = await call("plan_submit", { ...args, wait_s: 0 });
    check(retry.deduplicated && retry.job_id === result.job_id && await inventory() === 1 &&
      await read() === "#.#", "permission change preserves prior request " + id);
    await protect(false);
  }
  await reset(3);
  const short = request("budget", [batch(box)]);
  short.budget.place_budget = 1;
  const limited = await call("plan_submit", short);
  const partial = await call("plan_query", { job_id: limited.job_id });
  check(partial.status === "paused" && partial.pause_reason === "budget_exhausted" && partial.completed_steps === 1 &&
    partial.receipt.operations.filter(op => op.kind === "place_block").length === 1 && await read() === "#.." &&
    await inventory() === 2, "one placement budget funds only the first real action");
  await call("stop");

  await reset(3);
  const interrupted = request("stop", [batch({ origin, size: [1, 1, 1] }), { id: "gap", type: "wait", ticks: 100 },
    batch({ origin, offsets: [[2, 0, 0]] }, place, "tail")]);
  interrupted.wait_s = 0;
  const started = await call("plan_submit", interrupted);
  for (let i = 0; i < 60 && await read() !== "#.."; i++) await sleep(50);
  check(await read() === "#.." && await inventory() === 2, "first placement visible before stop");
  await call("stop");
  const duplicate = await call("plan_submit", interrupted);
  const stopped = await call("plan_query", { job_id: started.job_id });
  check(duplicate.deduplicated && duplicate.job_id === stopped.job_id && stopped.status === "stopped" &&
    stopped.receipt.operations.filter(op => op.kind === "place_block").length === 1 &&
    await read() === "#.." && await inventory() === 2, "stopped request cannot resume or write twice");

  await reset(0);
  command("fill " + key(origin) + " " + key(cells[2]) + " minecraft:lever[face=floor,facing=north,powered=false]");
  const switches = async () => (await scan("minecraft:lever")).map(p => p?.powered).join(",");
  for (let i = 0; i < 40 && await switches() !== "false,false,false"; i++) await sleep(100);
  check(await switches() === "false,false,false", "three switches start off");
  const toggle = request("press", [batch(pattern, { type: "use_block", empty_hand: true })]);
  toggle.budget.place_budget = 0;
  const pressed = await call("plan_submit", toggle);
  const same = await call("plan_submit", { ...toggle, wait_s: 0 });
  const presses = await call("plan_query", { job_id: pressed.job_id });
  check(pressed.status === "completed" && same.deduplicated && same.job_id === pressed.job_id &&
    presses.completed_steps === 2 && presses.receipt.operations.filter(op => op.kind === "use_block").length === 2 &&
    await switches() === "true,false,true", "new request reuses the mask for two presses with no place budget");
  await reset(0);
  // Equal-length request ids, the same points, action and budgets. Count only plan submissions, not fixture reads.
  for (const [width, stride] of [[3, 1], [16, 1], [16, 2], [16, 8]]) {
    const points = Array.from({ length: width / stride }, (_, i) => ({ ...origin, x: origin.x + i * stride }));
    const aim = { type: "look_at" };
    const mask = ("#" + ".".repeat(stride - 1)).repeat(points.length);
    const forms = {
      explicit: points.map((pos, i) => ({ id: "area_" + (i + 1) + "_1", ...aim, pos })),
      list: [batch(points, aim)],
      line: [batch({ start: origin, stride: { x: stride, y: 0, z: 0 }, count: points.length }, aim)],
      offsets: [batch({ origin, offsets: points.map(p => [p.x - origin.x, 0, 0]) }, aim)],
      layers: [batch({ origin, layers: [[mask]] }, aim)],
    };
    if (stride === 1) forms.size = [batch({ origin, size: [width, 1, 1] }, aim)];
    const measures = {};
    for (const [form, steps] of Object.entries(forms)) {
      const args = request([width, stride, form.padEnd(8, "-")].join("-"), steps);
      args.budget.max_steps = points.length;
      args.budget.place_budget = 0;
      const result = await call("plan_submit", args);
      if (result.status !== "completed" || result.deduplicated || result.brief_state.job.completed_steps !== points.length) {
        throw Error("Incomplete position comparison for " + form);
      }
      measures[form] = { submissions: 1, bytes: lengths(args) };
    }
    check(stride > 1 || measures.size.bytes < measures.explicit.bytes, "position request bytes " + points.length + "/" + width,
      { width, targets: points.length, measures });
  }
}
