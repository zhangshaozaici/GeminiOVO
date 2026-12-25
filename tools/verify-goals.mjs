import { setTimeout as sleep } from "node:timers/promises";

export async function verifyGoals({ call, check, command }) {
  const { x, y, z } = (await call("companion_status")).position;
  const cells = [-1, 0, 1].map(dx => ({ x: x + dx, y, z: z - 2 }));
  const coords = p => [p.x, p.y, p.z].join(" ");
  const item = "minecraft:oak_log";
  const place = { type: "place_block", ensure: true, item_id: item, expect_state: { axis: "y" }, face: "up", auto_equip: true };
  const row = action => ({ id: "row", for_each_pos: cells, body_steps: [action] });
  const inventory = async () => (await call("observe", { scope: "inventory", item_filter: item }))
    .inventory.reduce((n, i) => n + i.count, 0);
  const axes = async () => {
    // An unfiltered block palette only returns a representative point per type.
    // Read each exact cell for air and use the filtered scan for the native axis.
    const { containers } = await call("observe", { scope: "container", block_positions: cells });
    const { blocks } = await call("observe", { scope: "blocks", block_pos: cells[1], radius: 2,
      vertical_radius: 1, detail: "full", item_filter: item, limit: 128 });
    if (blocks.truncated || blocks.skipped_unloaded_chunks || blocks.skipped_protected) throw Error("Incomplete block goal evidence");
    return cells.map((p, i) => {
      const cell = containers[i];
      if (cell.access !== "allowed" || coords(cell.pos) !== coords(p)) throw Error("Unreadable goal fixture");
      if (cell.block_id === "minecraft:air") return "-";
      return cell.block_id === item ? blocks.blocks.find(b => coords(b.pos) === coords(p))?.properties.axis ?? "?" : cell.block_id;
    }).join("");
  };
  const seed = async (pattern, count) => {
    command("clear @a " + item);
    if (count) command("give @a " + item + " " + count);
    cells.forEach((p, i) => command("setblock " + coords(p) + " " +
      (pattern[i] === "-" ? "air" : item + "[axis=" + pattern[i] + "]")));
    for (let i = 0; i < 40 && (await axes() !== pattern || await inventory() !== count); i++) await sleep(100);
    check(await axes() === pattern && await inventory() === count, "block goal fixture " + pattern + " stock " + count);
  };
  const wakes = async () => (await call("companion_status", { include_metrics: true })).metrics.model_wakeups;
  const submit = async (id, steps, place_budget, break_budget = 0) => {
    const before = await wakes();
    const result = await call("plan_submit", { request_id: "goal-" + id, wait_s: 12, compact: true, steps,
      budget: { max_ticks: 200, max_steps: 8, place_budget, break_budget } });
    const query = await call("plan_query", { job_id: result.job_id });
    const extraWakeups = await wakes() - before - 1;
    check(result.brief_state.job.job_id === query.job_id && result.status === query.status,
      "same-job settlement " + id);
    check(extraWakeups === 0, "no extra controller wakeup " + id, { submissions: 1, extraWakeups });
    if (query.block_goals) {
      const summary = result.brief_state.job.block_goals;
      check(summary?.satisfied === query.block_goals.satisfied && summary?.written === query.block_goals.written &&
        summary?.remaining_place_budget === query.block_goals.remaining_place_budget &&
        summary?.remaining_break_budget === query.block_goals.remaining_break_budget && !summary.targets &&
        (!summary.conflicts || summary.differences?.some(cell => cell.status === "conflict")),
        "compact final counts agree " + id, { matched: summary.satisfied, written: summary.written,
          placeLeft: summary.remaining_place_budget, breakLeft: summary.remaining_break_budget });
      const { spatial } = await call("observe", { scope: "spatial", job_id: result.job_id });
      const confirmed = query.block_goals.targets.filter(target => target.written);
      check(!spatial.truncated && !spatial.unreadable && spatial.entries.length === confirmed.length &&
        confirmed.every(target => spatial.entries.some(entry => entry.op_id === target.op_id &&
          entry.step_id === target.step_id && coords(entry.pos) === coords(target.pos) &&
          entry.purpose === "target" && entry.stale === (target.status === "conflict"))),
        "history credits only confirmed companion writes " + id);
    }
    return query;
  };
  await seed("---", 3);
  const empty = await submit("empty", [row(place)], 3);
  check(empty.status === "completed" && empty.block_goals.satisfied === 3 && empty.block_goals.written === 3 &&
    empty.block_goals.remaining_place_budget === 0 && await axes() === "yyy" && await inventory() === 0,
    "empty row uses exactly three blocks and three placements");
  const strict = await submit("strict", [row({ ...place, ensure: false })], 3);
  check(strict.status === "failed" && /occupied/.test(strict.detail) && !strict.block_goals &&
    await axes() === "yyy" && await inventory() === 0, "strict placement still rejects an occupied cell");
  await seed("-y-", 3);
  const middle = await submit("middle", [row(place)], 2);
  check(middle.status === "completed" && middle.completed_steps === 3 && await axes() === "yyy" &&
    await inventory() === 1 && middle.receipt.operations.filter(op => op.kind === "place_block").length === 2,
    "matching middle target costs no placement, no extra submission");
  await seed("yyy", 0);
  const ready = await submit("ready", [row(place)], 0);
  check(ready.status === "completed" && ready.receipt.operations.length === 0 && await axes() === "yyy" &&
    await inventory() === 0, "all matches need neither stock nor budget");
  await seed("yx-", 2);
  const wrong = await submit("wrong", [row(place)], 2);
  const conflict = wrong.block_goals.targets[1];
  check(wrong.status === "failed" && wrong.block_goals.satisfied === 1 && wrong.block_goals.unattempted === 1 &&
    wrong.block_goals.conflicts === 1 && wrong.block_goals.written === 0 && wrong.receipt.operations.length === 0 &&
    wrong.block_goals.remaining_place_budget === 2 && conflict.status === "conflict" && conflict.actual_block === item &&
    conflict.expect_state.axis === "y" && conflict.actual_state.axis === "x" && coords(conflict.pos) === coords(cells[1]) &&
    await inventory() === 2 && await axes() === "yx-", "wrong axis is preserved and the untouched tail is separate");
  const unloaded = await submit("unloaded", [{ ...place, id: "far", pos: { x: x + 5000, y, z } }], 1);
  check(unloaded.status === "failed" && unloaded.block_goals.unknown === 1 && unloaded.block_goals.written === 0 &&
    unloaded.block_goals.remaining_place_budget === 1 && !unloaded.block_goals.targets[0].actual_block &&
    (await call("companion_status")).position.x === x && await inventory() === 2,
    "unloaded goal remains unknown without approaching or spending");
  await seed("---", 0);
  const cleared = await submit("clear", [row({ type: "break_block", ensure: true })], 0);
  check(cleared.status === "completed" && cleared.receipt.operations.length === 0 && await axes() === "---",
    "explicit air goals do not start mining or consume a break");
  command("setblock " + coords(cells[1]) + " minecraft:dirt");
  for (let i = 0; i < 40 && await axes() !== "-minecraft:dirt-"; i++) await sleep(50);
  check(await axes() === "-minecraft:dirt-", "single dirt block between two air targets");
  const occupied = await submit("occupied", [{ ...place, id: "wrong-block", pos: cells[1] }], 1);
  check(occupied.status === "failed" && occupied.block_goals.targets[0].actual_block === "minecraft:dirt" &&
    occupied.block_goals.remaining_place_budget === 1 && occupied.receipt.operations.length === 0 &&
    await axes() === "-minecraft:dirt-", "a placement goal gives no authority to remove a different block");
  const denied = await submit("no-breaks", [row({ type: "break_block", ensure: true })], 0);
  check(denied.status === "paused" && denied.pause_reason === "budget_exhausted" &&
    denied.block_goals.written === 0 && denied.block_goals.unattempted === 1 && await axes() === "-minecraft:dirt-",
    "zero budget skips air but prevents a real break");
  const mined = await submit("mine", [row({ type: "break_block", ensure: true })], 0, 1);
  check(mined.status === "completed" && mined.block_goals.satisfied === 3 && mined.block_goals.written === 1 &&
    mined.block_goals.remaining_break_budget === 0 && await axes() === "---",
    "only the occupied middle cell is mined, including a final zero-budget skip");

  command('give @a minecraft:oak_log{BlockStateTag:{axis:"x"}} 2');
  for (let i = 0; i < 40 && await inventory() !== 2; i++) await sleep(50);
  check(await inventory() === 2, "two items with a native post-placement state override");
  const uncertain = await submit("uncertain", [row(place)], 3);
  check(uncertain.status === "failed" && uncertain.block_goals.unknown === 1 && uncertain.block_goals.written === 0 &&
    uncertain.block_goals.remaining_place_budget === 2 && uncertain.block_goals.unattempted === 2 &&
    uncertain.receipt.operations.filter(op => op.kind === "place_block" && op.effects === "unknown").length === 1 &&
    await axes() === "x--" && await inventory() === 1, "unknown effect is charged once without confirmation or retry");

  await seed("---", 3);
  const pending = submit("changed", [{ ...place, id: "first", pos: cells[0] },
    { id: "gap", type: "wait", ticks: 35 }, { ...place, id: "second", pos: cells[1] },
    { ...place, id: "third", pos: cells[2] }], 3);
  for (let i = 0; i < 60 && await axes() !== "y--"; i++) await sleep(50);
  check(await axes() === "y--" && await inventory() === 2, "first placement visible before external edits");
  command("setblock " + coords(cells[0]) + " air");
  command("setblock " + coords(cells[1]) + " " + item);
  const changed = await pending;
  check(changed.status === "failed" && changed.completed_steps === 4 && await axes() === "-yy" &&
    await inventory() === 1 && changed.block_goals?.written === 2 && changed.block_goals?.satisfied === 2 &&
    changed.block_goals?.conflicts === 1 && changed.block_goals?.remaining_place_budget === 1 &&
    changed.block_goals.targets[0].written && changed.block_goals.targets[0].status === "conflict" &&
    !changed.block_goals.targets[1].written && changed.block_goals.targets[1].status === "satisfied",
    "external fill skips a write and withdrawal fails final verification, retaining both confirmed writes");
  await seed("---", 0);
}
