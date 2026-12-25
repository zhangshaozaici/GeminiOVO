import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { alignHostUsage } from "./host-usage-align.mjs";
import { withBridge } from "./verify-feedback.mjs";

export function summarizeJourney(samples, skillBytes, records = [], overlapMode = "unknown") {
  const sum = key => samples.reduce((n, row) => n + row[key], 0);
  const tools = samples.flatMap(row => row.tools);
  const count = name => tools.filter(t => t === name).length;
  const completed = sum("completed");
  const toolBytes = sum("requestBytes") + sum("replyBytes");
  const { host_usage } = alignHostUsage({ records, overlapMode });
  const total = {
    failedSubmissions: sum("failedSubmissions"), corrections: sum("corrections"),
    toolCalls: tools.length, submissions: count("plan_submit"), reobservations: count("observe"),
    continuations: count("get_events"), http: sum("http"),
    ...Object.fromEntries(["split", "samplingCalls", "manualApproaches", "routeCorrections", "idleMs",
      "completionMs", "searches", "replans"].map(key => [key, Number.isFinite(sum(key)) ? sum(key) : "unmeasured"])),
    requestBytes: sum("requestBytes"), replyBytes: sum("replyBytes"), toolBytes,
    withSkillBytes: toolBytes + skillBytes,
    modelTurns: host_usage.turns_count || "unmeasured", ...host_usage.totals
  };
  const perSuccess = Object.fromEntries(Object.entries(total).map(([key, n]) =>
    [key, typeof n === "number" && completed ? n / completed : "unmeasured"]));
  return { goals: sum("goals"), completed, skillBytes, cacheOverlap: host_usage.effective_overlap_mode, total, perSuccess };
}

const key = p => [p.x, p.y, p.z].join(" ");
const log = "minecraft:oak_log";
const air = "minecraft:air";
const dirt = "minecraft:dirt";

async function until(predicate) {
  for (let i = 0; i < 160; i++) {
    if (await predicate()) return;
    await sleep(50);
  }
  throw Error("Journey fixture or expected interaction did not settle");
}

export async function verifyJourney({ call, check, command, switchSession, restartCopy }) {
  const status = () => call("companion_status", { include_metrics: true });
  const { x, y: base, z } = (await status()).position;
  const y = base + 15;
  const p = (dx, dy = 0, dz = 0) => ({ x: x + dx, y: y + dy, z: z + dz });
  const tp = "tp @a " + [x+0.5, y, z+0.5, -90, 0].join(" ");
  const count = async item => (await call("observe", { scope: "inventory", item_filter: item }))
    .inventory.reduce((n, stack) => n + stack.count, 0);
  const read = async positions => {
    const { containers } = await call("observe", { scope: "container", block_positions: positions });
    return positions.map((pos, i) => {
      const cell = containers[i];
      if (cell?.access !== "allowed" || key(cell.pos) !== key(pos)) throw Error("Missing journey cell");
      return cell.block_id;
    });
  };
  const lower = [-1, 0, 1].map(dx => p(dx, 0, -2));
  const upper = lower.map(a => ({ ...a, y: y+1 }));
  const scan = { scope: "blocks", block_pos: lower[1], radius: 2, vertical_radius: 1,
    item_filter: log, detail: "full", compact: true };
  function axes({ blocks }) {
    if (blocks.truncated || blocks.skipped_unloaded_chunks || blocks.skipped_protected)
      throw Error("Incomplete layout scan");
    return [...lower, ...upper].map(pos => blocks.blocks.find(b => key(b.pos) === key(pos))?.properties.axis ?? "-").join("");
  }
  async function prepareLayout() {
    command("clear @a");
    command("fill " + key(p(-3, -1, -3)) + " " + key(p(17, 8, 3)) + " air");
    command("fill " + key(p(-3, -1, -3)) + " " + key(p(3, -1, 3)) + " stone");
    command("setblock " + key(lower[1]) + " oak_log[axis=y]");
    command(tp);
    command("item replace entity @a weapon.mainhand with oak_log 5");
    await until(async () => key((await status()).position) === key(p(0)) && await count(log) === 5 &&
      (await read([...lower, ...upper])).join() === [air, log, air, air, air, air].join() &&
      axes(await call("observe", scan)) === "-y----");
  }
  async function verifyWrites(jobs, expected, breakAllowance, placeAllowance) {
    const writes = [];
    let breaks = 0, places = 0;
    for (const summary of jobs) {
      const { job_id } = summary;
      const job = await call("plan_query", { job_id, detail: "full" });
      const { spatial } = await call("observe", { scope: "spatial", job_id });
      const ops = job.receipt.operations.filter(op => op.kind !== "select_hotbar");
      check(job.status === summary.status && job.receipt_version === summary.receipt_version &&
        !spatial.truncated && !spatial.unreadable && spatial.entries.length === ops.length &&
        ops.every(op => op.effects === "confirmed" && spatial.entries.some(e => e.op_id === op.op_id &&
          e.source === op.kind && e.tick === op.settled_at_tick)), "confirmed operations agree with independent history");
      const chargedBreaks = summary.allowance.break_budget - job.remaining_break_budget;
      const chargedPlaces = summary.allowance.place_budget - job.remaining_place_budget;
      const count = kind => ops.filter(op => op.kind === kind).length;
      check(chargedBreaks === count("path_clear") + count("break_block") &&
        chargedPlaces === count("path_scaffold") + count("place_block") &&
        (summary.navigation?.path_clear ?? 0) === count("path_clear") &&
        (summary.navigation?.path_scaffold ?? 0) === count("path_scaffold"),
        "ledger charges match observed writes for this submission, including any partial attempt");
      breaks += chargedBreaks;
      places += chargedPlaces;
      for (const op of ops) writes.push([op.kind, key(spatial.entries.find(e => e.op_id === op.op_id).pos)]);
    }
    check(JSON.stringify(writes) === JSON.stringify(expected.map(([kind, pos]) => [kind, key(pos)])),
      "exact ordered edits, with no charge for external contributions");
    // A retry borrows the unused part of the original allowance. Never count this credit twice.
    return { breaks: breakAllowance - breaks, places: placeAllowance - places, checkedAgainstLedger: true };
  }

  async function session(bridge, combined, phase, skillBytes) {
    const variant = combined ? "combined" : "reference";
    const prefix = "journey-" + phase + "-" + variant;
    const samples = [];
    async function measure(name, goals, run, verify) {
      const sample = { name, goals, tools: [], requestBytes: 0, replyBytes: 0, corrections: 0, failedSubmissions: 0,
        manualApproaches: 0, routeCorrections: 0 };
      const jobs = [];
      const tool = (name, args) => {
        sample.tools.push(name);
        return bridge(name, args, (input, output) => {
          sample.requestBytes += input;
          sample.replyBytes += output;
        });
      };
      let last;
      const submit = async (id, steps, budget, watch_items) => {
        const moves = steps.filter(step => step.type === "move_to").length;
        sample.manualApproaches += moves;
        if (sample.failedSubmissions) sample.routeCorrections += moves;
        if (last) sample.idleMs += performance.now() - last;
        const result = await tool("plan_submit", { request_id: "journey-" + phase[0] + variant[0] + "-" + id, steps, budget,
          wait_s: 15, compact: true, watch_items, ...(combined && { want_delta: true }) });
        last = performance.now();
        const job = result.brief_state.job;
        if (result.resync_required || result.wait_interrupted || !job.job_id) throw Error("Incomplete journey response");
        if (job.status !== "completed") sample.failedSubmissions++;
        jobs.push({ ...job, allowance: budget });
        return result.brief_state;
      };
      sample.idleMs = 0;
      const { metrics: before } = await status();
      const start = performance.now();
      // A later short-range search may have no cost estimate. Keep the measured route
      // under its actual search number, never a preceding job's cached estimate.
      const observeRoute = navigation => {
        const search = navigation.searches - before.navigation.searches;
        if (search > 0 && Number.isFinite(navigation.estimate?.score)) {
          sample.lastSegment = { search, ...navigation.estimate };
        }
      };
      await run({ submit, tool, sample, start, observeRoute });
      sample.completionMs = Math.round(last - start);
      sample.idleMs = Math.round(sample.idleMs);
      const { metrics: after, position } = await status();
      const searches = after.navigation.searches - before.navigation.searches;
      observeRoute(after.navigation);
      Object.assign(sample, {
        http: after.controller_http_requests - before.controller_http_requests,
        split: after.split_wait_http_calls - before.split_wait_http_calls,
        samplingCalls: after.recorder_mcp_calls - before.recorder_mcp_calls,
        physicsTicks: after.physics_advance_count - before.physics_advance_count,
        tickWindowP95Ms: after.tick_p95_ms, tickWindow: "latest up to 200 server ticks",
        routeCostScope: "last observed segment with an estimate",
        searches, replans: after.navigation.replans - before.navigation.replans
      });
      check(sample.http === sample.tools.length + sample.split && sample.tools.length === after.mcp_roundtrips - before.mcp_roundtrips,
        "observer reads are separate from real bridge submissions and internal waits");
      await verify(jobs, position, sample);
      sample.completed = goals;
      samples.push(sample);
      check(true, prefix + " " + name, sample);
    }

    await measure("layout", 6, async ({ submit, tool, sample }) => {
      const body = { type: "place_block", item_id: log, expect_state: { axis: "y" }, face: "up", ...(combined && { ensure: true }) };
      const row = points => [{ id: "row", for_each_pos: points, body_steps: [body] }];
      const budget = { max_steps: 4, max_ticks: 240, break_budget: 0, place_budget: 3 };
      const first = await submit("lower", row(lower), combined ? budget : { ...budget, max_steps: 3, max_ticks: 120 }, [log]);
      let next = upper;
      if (combined) {
        const ref = first.job.position_sets.row;
        check(first.job.status === "completed" && first.inventory_counts[log] === 3 && ref.ref &&
          ref.satisfied === 3 && ref.written === 2 && first.job.block_goals.remaining_place_budget === 1,
          "matched cell costs no item and contributes to the next layer");
        next = { ref: ref.ref, select: "satisfied", offset: [0, 1, 0] };
      } else {
        check(first.job.status === "failed" && /occupied/.test(first.job.detail) && first.inventory_counts[log] === 4 &&
          first.job.step_id === "row_2_1" && axes(await tool("observe", scan)) === "yy----",
          "strict placement stops at the existing log and a scoped scan confirms both axes");
        sample.corrections++;
        const tail = await submit("tail", row([lower[2]]), { ...budget, max_steps: 1, max_ticks: 120, place_budget: 2 }, [log]);
        check(tail.job.status === "completed" && tail.inventory_counts[log] === 3, "resume at only the unwritten cell");
      }
      const second = await submit("upper", row(next), budget, [log]);
      check(second.job.status === "completed" && second.inventory_counts[log] === 0 &&
        (!combined || second.job.block_goals.remaining_place_budget === 0), "second task finishes with the last three items");
    }, async (jobs, position, sample) => {
      const balance = await verifyWrites(jobs, [lower[0], lower[2], ...upper].map(pos => ["place_block", pos]), 0, 6);
      const stock = await count(log);
      check(key(position) === key(p(0)) && axes(await call("observe", scan)) === "yyyyyy" && stock === 0 &&
        balance.breaks === 0 && balance.places === 1,
        "both layers upright at the same position using exactly five logs");
      sample.materialUsed = 5 - stock;
      sample.remaining = { ...balance, checkedAgainstGoalReceipt: combined };
    });

    // The reference supplies an explicit legal standing point before the click. The combined
    // submission delegates that choice with the same movement grants and edit allowance.
    const obstacle = p(5, 1), gap = p(8, -1), far = p(15, 1);
    const pick = "minecraft:iron_pickaxe", glass = "minecraft:glass", lever = "minecraft:lever";
    const cells = [obstacle, gap, far];
    const powered = async () => (await call("observe", { scope: "blocks", item_filter: lever, block_pos: far,
      radius: 1, detail: "full" })).blocks.blocks.find(b => key(b.pos) === key(far))?.properties.powered;
    for (const name of ["mixed", "paved", "click"]) {
      const click = name === "click", paved = name === "paved";
      command("clear @a");
      command("fill " + key(p(-1, -1, -1)) + " " + key(p(16, 2, 1)) + " bedrock");
      command("fill " + key(p(0)) + " " + key(p(15, 1)) + " air");
      command("setblock " + key(obstacle) + " glass");
      command("setblock " + key(gap) + " air");
      command("setblock " + key(far) + (click ? " lever[face=wall,facing=west,powered=false]" : " glass"));
      command(tp);
      command("item replace entity @a weapon.mainhand with iron_pickaxe");
      command("item replace entity @a inventory.0 with dirt 1");
      await until(async () => key((await status()).position) === key(p(0)) &&
        (await read(cells)).join() === [glass, air, click ? lever : glass].join() &&
        (!click || await powered() === "false") && await count(pick) === 1 && await count(dirt) === 1);
      const settled = (await status()).metrics.physics_advance_count + 3;
      await until(async () => (await status()).metrics.physics_advance_count >= settled);
      const edit = { allow_clear: true, allow_place: true };
      const target = { id: "target", pos: far, ...(click ? { type: "use_block", empty_hand: true } :
        { type: "break_block", face: "west", ...(combined && { ensure: true }) }) };
      const steps = combined ? [{ ...target, auto_approach: true, ...edit }] : [
        { id: "approach", type: "move_to", pos: p(11), range: 0.5, ...edit }, target
      ];
      const budget = { max_steps: 2, max_ticks: 300, break_budget: click ? 1 : 2, place_budget: 1 };
      await measure(name, 1, async ({ submit, start, sample, observeRoute }) => {
        const reply = submit(name, steps, budget, [dirt]);
        let finished = false;
        reply.then(() => { finished = true; }, () => { finished = true; });
        let changed = false;
        do {
          const { position, metrics } = await status();
          observeRoute(metrics.navigation);
          if (paved && !changed && (await read([obstacle]))[0] === air) {
            command("setblock " + key(gap) + " stone");
            changed = true;
          }
          if (position.x >= x+10 && position.y === y && position.z === z) {
            sample.arrivalMs = Math.round(performance.now() - start);
            break;
          }
          await sleep(45);
        } while (!finished);
        const result = await reply;
        if (!Number.isFinite(sample.arrivalMs) && result.position?.x >= x+10 && result.position.y === y && result.position.z === z) {
          sample.arrivalMs = Math.round(performance.now() - start);
          sample.arrivalObservedAtCompletion = true;
        }
        check(result.job.status === "completed" && result.inventory_counts[dirt] === Number(paved) &&
          (!paved || changed), "target reached with the expected stock after " + name);
      }, async (jobs, position, sample) => {
        const goal = jobs[0].block_goals;
        const edits = [["path_clear", obstacle]];
        if (!paved) edits.push(["path_scaffold", gap]);
        edits.push([target.type, far]);
        const balance = await verifyWrites(jobs, edits, budget.break_budget, budget.place_budget);
        const afterCells = await read(cells);
        check(afterCells.join() === [air, paved ? "minecraft:stone" : dirt, click ? lever : air].join(),
          "obstacle, support and target match the receipt for " + name);
        if (click) check(await powered() === "true", "one empty-hand click turned the lever on");
        const stock = await count(dirt);
        check(await count(pick) === 1 && stock === Number(paved) && balance.breaks === 0 && balance.places === stock,
          "tool retained and material balance correct");
        check(position.x >= x+10 && position.y === y && position.z === z && Number.isFinite(sample.arrivalMs),
          "observed arrival and final standing point near " + name);
        check(sample.searches > 0 && Number.isFinite(sample.lastSegment?.score),
          "measured route score for " + name + " across " + sample.searches + " searches");
        if (combined && !click) check(goal.remaining_place_budget === balance.places && goal.remaining_break_budget === balance.breaks &&
          goal.satisfied === 1 && goal.written === 1, "separate navigation and target charges for " + name);
        sample.materialUsed = 1 - stock;
        sample.position = [position.x-x, position.y-y, position.z-z];
        sample.remaining = { ...balance, checkedAgainstGoalReceipt: combined && !click };
      });
    }

    const summary = summarizeJourney(samples, skillBytes);
    check(summary.completed === 9 && summary.completed === summary.goals, "journey summary", { phase, variant, ...summary });
    return summary;
  }

  // Canonical Git blob size at a7f9f79, also available in shallow checkouts. Compare UTF-8 with LF on both sides.
  const guide = await readFile(new URL("../plugin/skills/play-minecraft/SKILL.md", import.meta.url), "utf8");
  const sizes = [8526, Buffer.byteLength(guide.replaceAll("\r\n", "\n"))];
  await prepareLayout();
  await call("stop");
  for (const first of [false, true]) {
    const home = await restartCopy(first ? "combined" : "reference");
    await switchSession("geminiovo-telemetry-recorder");
    await withBridge(home, async bridge => {
      await prepareLayout();
      await session(bridge, first, "cold", sizes[Number(first)]);
      await prepareLayout();
      await session(bridge, !first, "repeat", 0);
    });
  }
}
