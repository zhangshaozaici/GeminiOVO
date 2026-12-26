import { setTimeout as sleep } from "node:timers/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export async function withBridge(home, run) {
  const script = fileURLToPath(new URL("../plugin/forge-mcp-bridge.mjs", import.meta.url));
  const child = spawn(process.execPath, [script], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
    env: { ...process.env, GEMINI_OVO_FORGE_HOME: home, GEMINI_OVO_BRIDGE_INLINE_WAIT: "" } });
  const ended = once(child, "exit");
  const pending = new Map();
  let seq = 0;
  createInterface({ input: child.stdout }).on("line", line => {
    const { id, result } = JSON.parse(line);
    pending.get(id)?.(result);
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => reject(Error("Isolated bridge timeout")), 20000);
    pending.set(id, result => {
      clearTimeout(timer);
      pending.delete(id);
      if (!result || result.isError) reject(Error("Isolated bridge request failed"));
      else resolve(result);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  try {
    await request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "play-test", version: "1" } });
    const status = await request("tools/call", { name: "companion_status", arguments: {} });
    if (!status.structuredContent?.world_ready) throw Error("Bridge handoff needs a ready world");
    await run(async (name, args, measure) => {
      const result = await request("tools/call", { name, arguments: args });
      if (args.compact && result.structuredContent) throw Error("Repeated bridge JSON");
      measure?.(Buffer.byteLength(JSON.stringify({ name, arguments: args })), Buffer.byteLength(result.content[0].text));
      return JSON.parse(result.content[0].text);
    });
  } finally {
    child.stdin.end();
    await ended;
  }
}

export async function verifyFeedback({ call, check, command, home, switchSession }) {
  const { x, y, z } = (await call("companion_status")).position;
  const cells = [-1, 0, 1].map(dx => ({ x: x + dx, y, z: z - 2 }));
  const key = p => [p.x, p.y, p.z].join(" ");
  const item = "minecraft:oak_log";
  const dirt = "minecraft:dirt";
  const air = "minecraft:air";
  const stock = async () => (await call("observe", { scope: "inventory", item_filter: item }))
    .inventory.reduce((n, stack) => n + stack.count, 0);
  const blocks = async () => (await call("observe", { scope: "container", block_positions: cells }))
    .containers.map((c, i) => c.access === "allowed" && key(c.pos) === key(cells[i]) ? c.block_id : "?");
  async function verifyWorld(expected, count, label) {
    for (let attempt = 0; attempt < 50; attempt++) {
      if ((await blocks()).join() === expected.join() && await stock() === count) return check(true, label);
      await sleep(50);
    }
    throw Error(label);
  }
  async function seed() {
    command("clear @a " + item);
    command("give @a " + item + " 3");
    cells.forEach((p, i) => command("setblock " + key(p) + " " + (i === 1 ? dirt : air)));
    await verifyWorld([air, dirt, air], 3, "three items with occupied middle target");
  }
  const watch = { compact: true, watch_items: [item] };
  const plan = { ...watch, request_id: "strict-feedback", wait_s: 10, want_delta: true,
    budget: { place_budget: 3, break_budget: 0, max_steps: 3, max_ticks: 180 },
    steps: [{ id: "row", for_each_pos: cells, body_steps: [
      { type: "place_block", face: "up", item_id: item, auto_equip: true },
    ] }] };
  await seed();
  // A full-suite run may already contain more events than the ring retained before this job.
  let prior = await call("get_events");
  if (prior.resync_required) prior = await call("get_events", { after: prior.earliest_seq - 1 });
  await call("get_events", { ack_cursor: prior.cursor, wait_mode: "attention" });
  const response = await call("plan_submit", plan);
  const initial = response.brief_state;
  const job = initial.job;
  check(job.status === "failed" && job.step_id === "row_2_1" && /occupied/.test(job.detail) &&
    job.recent_op.step_id === "row_1_1" && job.recent_op.effects === "confirmed" &&
    job.step_input.state === "not_issued" && !job.step_input.op_id && key(job.step_input.pos) === key(cells[1]) &&
    job.step_input.expected_item === item && job.unattempted_steps === 1, "prior placement cannot settle the occupied cell");
  await verifyWorld([item, dirt, air], 2, "only the first placement changed the world and inventory");
  check(job.step_input.actual_block === dirt && initial.inventory_counts[item] === 2,
    "known obstruction and remaining main inventory arrive with the failure");
  check(initial.mode === "full" && initial.snapshot_id && job.plan_rev === 1 && job.job_id &&
    !("status" in response) && !("plan_rev" in response) && !("job_id" in response),
    "incremental submission has one job envelope and a baseline");
  const poll = { ...watch, after: response.cursor, job_id: job.job_id, base_id: initial.snapshot_id,
    summary: true, brief_state: true, wait_mode: "attention", wait_s: 0 };
  const next = await call("get_events", poll);
  check(next.brief_state.mode === "unchanged" && next.brief_state.base_id === initial.snapshot_id &&
    !next.brief_state.job && !next.brief_state.inventory_counts && next.cursor >= response.cursor,
    "explicit unchanged continuation omits job and watched stock");
  const changed = await call("get_events", { ...poll, watch_items: [dirt] });
  check(changed.brief_state.mode === "full" && changed.brief_state.job.job_id === job.job_id &&
    changed.brief_state.inventory_counts[dirt] === 0 && !(item in changed.brief_state.inventory_counts),
    "changed watch scope restores only its own counts");
  const missed = await call("get_events", { ...poll, after: response.cursor + 1000 });
  check(missed.resync_required && missed.brief_state.mode === "full" && missed.brief_state.job.job_id === job.job_id,
    "cursor loss restores this job without an all-world observation");
  const expired = await call("get_events", { ...poll, base_id: "missing" });
  check(expired.brief_state.mode === "full" && expired.brief_state.job.job_id === job.job_id,
    "missing baseline restores this scope");
  const query = await call("plan_query", { job_id: job.job_id, detail: "full" });
  check(query.receipt.operations.filter(op => op.kind === "place_block").length === 1 &&
    query.step_input.actual_block === dirt && query.receipt_version === job.receipt_version,
    "full detail remains available for independent verification");
  const resume = (args = {}) => call("get_events", { wait_s: 0, ...args });
  const confirmed = await resume({ ack_snapshot: initial.snapshot_id });
  const retry = await resume();
  check([confirmed, retry].every(batch => batch.brief_state.mode === "unchanged" &&
    batch.brief_state.base_id === initial.snapshot_id && !batch.brief_state.job && !batch.brief_state.inventory_counts),
    "automatic waits reuse only the retained snapshot even when another reply has been sent");
  const { verifySnapshots } = await import("./verify-snapshots.mjs");
  await verifySnapshots({ call, check, command, verifyWorld, expected: [item, dirt, air], item, initial, poll, resume });
  const { verifyDecision, verifyDecisionObserver } = await import("./verify-decision.mjs");
  const jobId = await verifyDecision({ call, check, command, query, item, dirt, cells, key, after: response.cursor });
  const decision = { scope: "decision", job_id: jobId, watch_items: [item] };
  const retained = await call("observe", { ...decision, want_delta: true });
  const retainedWait = await call("get_events", { ...poll, job_id: jobId, base_id: undefined, want_delta: true });

  // Keep verification reads out of both counters. Only the real stdio bridge owns the writer here.
  await switchSession("geminiovo-telemetry-recorder");
  const replaced = await call("observe", { ...decision, base_id: retained.snapshot_id });
  const replacedWait = await call("get_events", { ...poll, job_id: jobId, base_id: retainedWait.brief_state.snapshot_id });
  check(replaced.mode === "full" && replaced.job.job_id === jobId &&
    replacedWait.brief_state.mode === "full" && replacedWait.brief_state.job.job_id === jobId,
    "reconnecting replaces both the decision and wait snapshots even for the same visible job");
  await verifyDecisionObserver({ call, check, jobId, after: response.cursor });
  const metrics = async () => (await call("companion_status", { include_metrics: true })).metrics;
  const guide = await readFile(new URL("../plugin/skills/play-minecraft/SKILL.md", import.meta.url), "utf8");
  const sample = [...guide.matchAll(/```json\s*([\s\S]*?)\s*```/g)]
    .map(match => JSON.parse(match[1])).find(plan => plan.request_id === "feedback-1");
  sample.steps[0].for_each_pos.start = cells[0];
  await withBridge(home, async bridge => {
    async function compare(legacy) {
      await seed();
      const before = await metrics();
      let bytes = 0;
      const calls = [];
      async function tool(name, args) {
        calls.push(name);
        const result = await bridge(name, args);
        bytes += Buffer.byteLength(JSON.stringify(result));
        return result;
      }
      const result = await tool("plan_submit", legacy
        ? { ...sample, request_id: "feedback-reference", want_delta: false } : sample);
      const summary = legacy ? await tool("plan_query", { job_id: result.job_id, detail: "summary" }) : result.brief_state.job;
      const inventory = legacy ? (await tool("observe", { scope: "inventory", compact: true, item_filter: item }))
        .inventory.reduce((n, stack) => n + stack.count, 0) : result.brief_state.inventory_counts[item];
      const after = await metrics();
      const http = after.controller_http_requests - before.controller_http_requests;
      const split = after.split_wait_http_calls - before.split_wait_http_calls;
      const goals = summary.block_goals;
      check(summary.status === "failed" && summary.step_input.state === "not_issued" &&
        summary.step_id === "row_2_1" && goals.differences[0].actual_block === dirt &&
        goals.satisfied === 1 && goals.written === 1 && goals.unattempted === 1 && goals.remaining_place_budget === 2 &&
        summary.position_sets.row.written === 1 && summary.position_sets.row.ref && inventory === 2,
        legacy ? "reference calls identify the occupied cell" : "play example reports the same blocker from submission alone");
      if (!legacy) check(result.brief_state.mode === "full" && result.brief_state.snapshot_id && !result.job_id &&
        !result.status && !result.plan_rev, "real split wait preserves one incremental job envelope");
      check(calls.length === (legacy ? 3 : 1) && http === calls.length + 1 && split === 1 &&
        after.mcp_roundtrips - before.mcp_roundtrips === calls.length,
        legacy ? "reference bridge calls" : "play bridge calls",
        { tools: calls, visibleCalls: calls.length, bridgeHttpCalls: http, split, replyBytes: bytes, modelTurns: "unmeasured" });
      await verifyWorld([item, dirt, air], 2, "independent checks agree with the bridge");
      return { bytes, summary, result };
    }
    const reference = await compare(true);
    const current = await compare(false);
    check(current.bytes < reference.bytes, "same delivery quality with two fewer tool calls and fewer reply bytes");
    const missing = await bridge("observe", { scope: "container", block_positions: [cells[2]], compact: true,
      after: current.result.cursor, want_delta: true });
    check(missing.containers.length === 1 && missing.containers[0].block_id === air &&
      missing.cursor >= current.result.cursor, "read only the unattempted cell when its content is needed");
    const started = await bridge("plan_submit", { ...watch, want_delta: true, after: missing.cursor, wait_s: 0.05,
      request_id: "feedback-wait", steps: [{ id: "pause", type: "wait", ticks: 200 }] });
    const active = started.brief_state.job;
    check(["running", "waiting", "queued"].includes(active.status), "ordinary timeout preserves active job");
    const continued = bridge("get_events", { ...poll, job_id: active.job_id, after: started.cursor, wait_s: 10,
      base_id: started.brief_state.snapshot_id });
    const cancellation = await bridge("stop", { reason: "feedback interruption" });
    const stopped = await continued;
    const update = stopped.brief_state;
    const version = update.mode === "full" ? update.job : update.deltas?.job?.patch;
    check(cancellation.stopped && cancellation.invalidated_job_id === active.job_id &&
      stopped.events.some(e => e.type === "plan_stopped" && e.invalidated_job_id === active.job_id) &&
      stopped.cursor > started.cursor && version?.status === "stopped" &&
      (update.mode === "full" ? version.job_id === active.job_id : update.base_id === started.brief_state.snapshot_id),
      "stop interrupts original job continuation without a second submission");
  });
  await switchSession("verify-geminiovo");
  command("clear @a " + item);
  for (const cell of cells) command("setblock " + key(cell) + " air");
  await verifyWorld([air, air, air], 0, "feedback fixture restored");
}
