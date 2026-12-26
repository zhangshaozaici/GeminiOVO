import assert from "node:assert/strict";
import { withBridge } from "../verify-feedback.mjs";

// Compare reads of the very same settled operations. Include interrupted work and a lost-reply retry.
export async function verifyBriefFeedback({ rpc, call, check, probe, switchSession, home }) {
  const item_id = "minecraft:coal";
  const stock = await probe("check");
  const select = { request_id: "brief-select", steps: [{ id: "change", type: "select_hotbar", hotbar_slot: 7 }],
    wait_s: 4, compact: true, watch_items: [item_id] };
  const first = await call("plan_submit", select);
  assert.equal(first.brief_state.inventory_counts[item_id], 2);
  assert.equal(first.brief_state.job.status, "completed");
  assert.equal(first.brief_state.job.progress.confirmed, 1);
  assert.ok(!first.brief_state.job.recent_op);

  const direct = async (name, args, measure) => {
    const params = { name, arguments: args };
    const result = await rpc("tools/call", params);
    assert.ok(!result.isError && !result.structuredContent);
    measure(Buffer.byteLength(JSON.stringify(params)), Buffer.byteLength(result.content[0].text));
    return JSON.parse(result.content[0].text);
  };
  const ids = [select.request_id, "empty", "many", "partial", "partial-put", "halt", "interrupted-click", "first", "second"];
  async function read(tool, transport, detail) {
    const counts = { calls: 0, inputBytes: 0, replyBytes: 0, incompleteJobs: 0, failedJobs: 0,
      retries: 0, hostUsage: "unmeasured" };
    function measure(input, reply) {
      counts.calls++;
      counts.inputBytes += input;
      counts.replyBytes += reply;
    }
    const jobs = {};
    for (const request_id of ids) {
      const job = await tool("plan_query", { request_id, detail, compact: true }, measure);
      jobs[request_id] = job;
      if (job.status === "failed") counts.failedJobs++;
      if (job.status !== "completed" || job.supply?.remaining || job.delivery?.remaining) counts.incompleteJobs++;
    }
    const retry = await tool("plan_submit", { request_id: "second", steps: [{
      id: "offer", type: "deliver_to_owner", item_id, count: 3, max_wait_ticks: 15
    }], compact: true, wait_s: 8, watch_items: [item_id] }, measure);
    counts.retries++;
    assert.equal(retry.deduplicated, true);
    assert.equal(retry.brief_state.job.job_id, jobs.second.job_id);
    assert.equal(retry.brief_state.job.receipt_version, jobs.second.receipt_version);
    assert.equal(retry.brief_state.inventory_counts[item_id], 2);
    assert.equal(retry.brief_state.job.delivery.received, 3);
    assert.deepEqual(await probe("check"), stock);
    const action = await tool("observe", { scope: "actions", query: "place_block",
      detail: detail === "brief" ? "summary" : "full", compact: true }, measure);
    const [entry] = action.actions.actions;
    assert.equal(action.actions.matched_count, 1);
    assert.equal(entry.requires_place_budget, true);
    assert.equal(entry.defaults.allow_place, false);
    assert.equal(!!entry.example, detail === "full");
    check(counts.calls === ids.length + 2, transport + " " + detail + " on the same settled jobs and one retry", counts);
    return { jobs, counts };
  }
  const full = await read(direct, "HTTP", "full");
  const short = await read(direct, "HTTP", "brief");
  for (const id of ids) {
    const before = full.jobs[id], job = short.jobs[id], receipt = before.receipt;
    assert.equal(job.detail_mode, "brief");
    for (const key of ["job_id", "status", "plan_rev", "receipt_version", "captured_at_tick", "completed_steps",
      "total_steps", "delivery", "supply", "requirements", "history_truncated"]) {
      assert.deepEqual(job[key], before[key], id + " " + key);
    }
    assert.equal(job.pause_reason ?? null, before.pause_reason);
    assert.equal(job.effects, receipt.effects);
    assert.equal(job.progress.confirmed, receipt.operations.filter(op => op.effects === "confirmed").length);
    assert.equal(job.progress.total, receipt.operations.length);
    assert.equal(job.no_effect_count ?? 0, receipt.operations.filter(op => op.effects === "none").length);
    for (const key of ["taken_count", "put_count", "dropped_count", "deficit_count"]) assert.equal(job[key] ?? 0, receipt[key]);
    assert.ok(!job.receipt && !job.decision_trace && !job.metrics);
  }
  assert.equal(short.jobs.partial.supply.remaining, 16);
  assert.equal(short.jobs.partial.next_action, "inspect_receipt");
  assert.equal(short.jobs["interrupted-click"].blocking_ops[0].kind, "take");
  assert.equal(short.jobs.halt.status, "stopped");
  assert.equal(short.jobs.first.delivery.received, 0);
  assert.equal(short.jobs.second.delivery.received, 3);
  const summary = await call("plan_query", { job_id: first.job_id, detail: "summary" });
  assert.equal(summary.recent_op.kind, "select_hotbar");
  assert.equal(summary.receipt_version, first.brief_state.job.receipt_version);
  assert.equal(summary.receipt_version, full.jobs[select.request_id].receipt_version);
  await switchSession("geminiovo-telemetry-recorder");
  await withBridge(home, async bridge => {
    const bridged = await read(bridge, "stdio", "brief");
    assert.deepEqual(bridged.jobs, short.jobs);
    for (const key of ["calls", "incompleteJobs", "failedJobs", "retries"]) {
      assert.equal(short.counts[key], full.counts[key]);
      assert.equal(bridged.counts[key], full.counts[key]);
    }
    check([short, bridged].every(r => r.counts.replyBytes < full.counts.replyBytes),
      "short feedback keeps all verified progress, gaps, stops and owner receipts on both transports");
  });
}
