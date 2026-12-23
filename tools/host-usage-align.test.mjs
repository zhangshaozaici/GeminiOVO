import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { alignHostUsage, alignHostUsageFile, parseUsageContent } from "./host-usage-align.mjs";

const script = fileURLToPath(new URL("./host-usage-align.mjs", import.meta.url));
const secretText = "SECRET_PROMPT_CHAT_DO_NOT_LEAK";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "geminiovo-host-usage-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

test("inclusive overlap avoids double counting cache_read_tokens and computes uncached input", () => {
  const out = alignHostUsage({
    overlapMode: "inclusive",
    records: [
      { turn_index: 1, input_tokens: 1000, cache_read_tokens: 600, output_tokens: 100, cost_usd: 0.015 },
      { turn_index: 2, input_tokens: 500, cache_read_tokens: 0, output_tokens: 0, cost_usd: 0 },
    ],
  });
  assert.equal(out.host_usage.effective_overlap_mode, "inclusive");
  assert.equal(out.host_usage.overlap_conflict, false);
  assert.equal(out.host_usage.totals.input_tokens, 1500);
  assert.equal(out.host_usage.totals.cache_read_tokens, 600);
  assert.equal(out.host_usage.totals.uncached_input_tokens, 900);
  assert.equal(out.host_usage.totals.total_input_tokens, 1500);
  assert.equal(out.host_usage.totals.output_tokens, 100);
  assert.equal(out.host_usage.totals.total_tokens, 1600);
  assert.equal(out.host_usage.totals.cost_usd, 0.015);
  assert.deepEqual(out.host_usage.unavailable_metrics, []);
});

test("exclusive overlap sums input_tokens and cache_read_tokens into total_input_tokens", () => {
  const out = alignHostUsage({
    overlapMode: "exclusive",
    records: [
      { input_tokens: 400, cache_read_tokens: 600, output_tokens: 80, cost_usd: 0.02 },
    ],
  });
  assert.equal(out.host_usage.effective_overlap_mode, "exclusive");
  assert.equal(out.host_usage.totals.uncached_input_tokens, 400);
  assert.equal(out.host_usage.totals.total_input_tokens, 1000);
  assert.equal(out.host_usage.totals.total_tokens, 1080);
});

test("unknown overlap or conflicting inclusive declaration refuses to combine input and cache tokens", () => {
  const unknown = alignHostUsage({
    records: [{ input_tokens: 500, cache_read_tokens: 200, output_tokens: 50 }],
  });
  assert.equal(unknown.host_usage.effective_overlap_mode, "unknown");
  assert.equal(unknown.host_usage.totals.total_input_tokens, "unmeasured");
  assert.equal(unknown.host_usage.totals.uncached_input_tokens, "unmeasured");
  assert.equal(unknown.host_usage.totals.total_tokens, "unmeasured");
  assert.equal(unknown.host_usage.totals.cost_usd, "unmeasured");
  assert.ok(unknown.host_usage.unavailable_metrics.includes("cost_usd"));

  const conflict = alignHostUsage({
    overlapMode: "inclusive",
    records: [{ input_tokens: 100, cache_read_tokens: 250, output_tokens: 10, cost_usd: 0.01 }],
  });
  assert.equal(conflict.host_usage.overlap_conflict, true);
  assert.equal(conflict.host_usage.effective_overlap_mode, "unknown");
  assert.equal(conflict.host_usage.totals.total_input_tokens, "unmeasured");
  assert.equal(conflict.host_usage.totals.uncached_input_tokens, "unmeasured");
});

test("preserves valid numeric zero and distinguishes empty records or partial missing metrics as unmeasured", () => {
  const zeros = alignHostUsage({
    overlapMode: "exclusive",
    records: [{ input_tokens: 0, cache_read_tokens: 0, output_tokens: 0, cost_usd: 0 }],
  });
  assert.equal(zeros.host_usage.totals.input_tokens, 0);
  assert.equal(zeros.host_usage.totals.cache_read_tokens, 0);
  assert.equal(zeros.host_usage.totals.output_tokens, 0);
  assert.equal(zeros.host_usage.totals.cost_usd, 0);
  assert.equal(zeros.host_usage.totals.total_input_tokens, 0);
  assert.equal(zeros.host_usage.totals.total_tokens, 0);
  assert.deepEqual(zeros.host_usage.unavailable_metrics, []);

  const empty = alignHostUsage({ overlapMode: "exclusive", records: [] });
  assert.equal(empty.host_usage.turns_count, 0);
  assert.equal(empty.host_usage.totals.input_tokens, "unmeasured");
  assert.equal(empty.host_usage.totals.cost_usd, "unmeasured");

  const partial = alignHostUsage({
    overlapMode: "exclusive",
    records: [
      { input_tokens: 100, cache_read_tokens: 50, output_tokens: 20, cost_usd: 0.01 },
      { input_tokens: 200, cache_read_tokens: 0, output_tokens: 30 },
    ],
  });
  assert.equal(partial.host_usage.totals.input_tokens, 300);
  assert.equal(partial.host_usage.totals.cost_usd, "unmeasured");
  assert.equal(partial.host_usage.partial_sums.cost_usd, 0.01);
  assert.equal(partial.host_usage.missing_turns.cost_usd, 1);
  assert.ok(partial.host_usage.unavailable_metrics.includes("cost_usd"));
});

test("drops private text fields and rejects non-numeric metric values without leaking secrets", () => {
  const ndjson = [
    JSON.stringify({
      turn_index: 1,
      input_tokens: 100,
      cache_read_tokens: "50",
      output_tokens: -5,
      cost_usd: secretText,
      prompt: secretText,
      messages: [{ role: "user", content: secretText }],
      transcript: secretText,
    }),
    JSON.stringify({
      turn_index: 2,
      input_tokens: 200,
      cache_read_tokens: 0,
      output_tokens: 40,
      cost_usd: 0.005,
      owner_name: secretText,
    }),
  ].join("\n");
  const parsed = parseUsageContent(ndjson, "ndjson");
  const out = alignHostUsage({ overlapMode: "exclusive", records: parsed.records });
  const serialized = JSON.stringify(out);
  assert.ok(!serialized.includes(secretText));
  assert.ok(!serialized.includes("prompt"));
  assert.ok(!serialized.includes("transcript"));
  assert.equal(out.host_usage.dropped_fields_count, 4);
  assert.equal(out.host_usage.rejected_value_counts.cache_read_tokens, 1);
  assert.equal(out.host_usage.rejected_value_counts.output_tokens, 1);
  assert.equal(out.host_usage.rejected_value_counts.cost_usd, 1);
  assert.equal(out.host_usage.turns[0].cache_read_tokens, "unmeasured");
  assert.equal(out.host_usage.turns[0].output_tokens, "unmeasured");
  assert.equal(out.host_usage.turns[0].cost_usd, "unmeasured");
  assert.equal(out.host_usage.totals.input_tokens, 300);
});

test("opt-in CLI requires --usage and aligns sanitized file beside recorder summary", t => {
  const missing = spawnSync(process.execPath, [script], { encoding: "utf8" });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /usage_path_required/);

  const dir = tempDir(t);
  const usagePath = path.join(dir, "usage.ndjson");
  const summaryPath = path.join(dir, "session.summary.json");
  const outPath = path.join(dir, "aligned.json");
  fs.writeFileSync(usagePath, JSON.stringify({
    input_tokens: 1200,
    cache_read_tokens: 800,
    output_tokens: 150,
    cost_usd: 0.024,
    chat: secretText,
  }) + "\n");
  fs.writeFileSync(summaryPath, JSON.stringify({
    model_wakeups: 2,
    agent_mcp_roundtrips: 4,
    recorder_mcp_calls_server: 9,
    raw_total_mcp_roundtrips: 13,
    mcp_roundtrip_source: "server_separated",
    tick_ms_summary: { samples: 10, median_avg: 1.5, p95_avg: 3.0 },
    jobs_recorded: 1,
    total_delivered: 4,
    resync_count: 0,
    missing_receipts: 0,
    disconnect_count: 0,
    unavailable_metrics: ["token_input", "token_output", "cache_read_tokens", "host_cost_usd"],
    owner_name: secretText,
  }));

  const run = spawnSync(process.execPath, [
    script, "--usage", usagePath, "--summary", summaryPath, "--overlap", "inclusive", "--out", outPath,
  ], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const text = fs.readFileSync(outPath, "utf8");
  assert.ok(!text.includes(secretText));
  const aligned = JSON.parse(text);
  assert.equal(aligned.game_side.model_wakeups, 2);
  assert.equal(aligned.game_side.agent_mcp_roundtrips, 4);
  assert.equal(aligned.game_side.recorder_mcp_calls_server, 9);
  assert.equal(aligned.host_usage.totals.uncached_input_tokens, 400);
  assert.equal(aligned.host_usage.totals.total_input_tokens, 1200);
  assert.equal(aligned.host_usage.totals.total_tokens, 1350);

  const direct = alignHostUsageFile({ usagePath, summaryPath, overlapMode: "inclusive" });
  assert.equal(direct.host_usage.totals.cost_usd, 0.024);
});
