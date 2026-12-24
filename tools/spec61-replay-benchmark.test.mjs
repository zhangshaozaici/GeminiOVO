// Offline end-to-end replay & benchmark tests for Ticket #70 (Spec #61).
// Scope: loopback HTTP mock modeled on LocalMcpEndpoint / ServerRuntime helpers +
// REAL plugin/forge-mcp-bridge.mjs, tools/telemetry-recorder.mjs, and tools/host-usage-align.mjs.
// Does NOT constitute live Minecraft 1.20.1 acceptance or host-metered token accounting.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runSpec61ReplayBenchmark } from "./spec61-replay-benchmark.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const harnessPath = path.join(__dirname, "spec61-replay-benchmark.mjs");
const CANARY_TOKEN = "canary-secret-token-spec61-70";
const CANARY_OWNER = "CanaryOwnerName70";
const CANARY_CHAT = "canary private owner chat 70";

test("spec61 replay chains all capabilities with alternating cold/warm controls and honest unmeasured metering", async (t) => {
  const report = await runSpec61ReplayBenchmark({
    warmRepeats: 2,
    completeAfterMs: 320,
    canaryToken: CANARY_TOKEN,
    canaryOwner: CANARY_OWNER,
    canaryChat: CANARY_CHAT,
  });

  // Strict separation between offline simulation and live MC 1.20.1 acceptance
  assert.equal(report.schema_version, 1);
  assert.equal(report.verification_scope, "offline_loopback_simulation");
  assert.equal(report.live_minecraft_acceptance, "pending_live_1_20_1_spectator_and_replay");

  // Honest 1% challenge target evaluation: never extrapolate from bytes, events, or roundtrips
  assert.equal(report.challenge_target_1pct.status, "unmeasured (awaiting host-metered live run)");
  assert.equal(report.challenge_target_1pct.achieved_ratio, null);

  // Cold-start (1 run per variant) strictly separated from warm-repeat (2 runs per variant)
  const expectedVariants = [
    "baseline_serialized",
    "proto_separate_wait",
    "proto_split_wait_no_recorder",
    "combined_split_wait_with_recorder",
  ];
  assert.deepEqual(Object.keys(report.variants).sort(), [...expectedVariants].sort());
  assert.equal(report.design.cold_runs_per_variant, 1);
  assert.equal(report.design.warm_repeats_per_variant, 2);
  assert.ok(Array.isArray(report.design.run_order));
  assert.equal(report.design.run_order.length, expectedVariants.length * 3);

  // Run order alternates rather than running all copies of one variant consecutively
  const warmSlice = report.design.run_order.slice(expectedVariants.length);
  const firstWarmBlock = warmSlice.slice(0, expectedVariants.length);
  const secondWarmBlock = warmSlice.slice(expectedVariants.length, expectedVariants.length * 2);
  assert.notDeepEqual(firstWarmBlock, secondWarmBlock, "warm repeat order must alternate across variants");

  for (const name of expectedVariants) {
    const v = report.variants[name];
    assert.equal(v.cold_start.sample_size, 1);
    assert.equal(v.cold_start.successes, 1, `${name} cold start should succeed`);
    assert.equal(v.cold_start.failures, 0);
    assert.equal(v.cold_start.denominator, "1/1");
    assert.equal(v.warm_repeat.sample_size, 2);
    assert.equal(v.warm_repeat.successes, 2, `${name} warm repeats should succeed`);
    assert.equal(v.warm_repeat.failures, 0);
    assert.equal(v.warm_repeat.denominator, "2/2");

    // Concrete latency and roundtrip fields present with raw ranges
    for (const phase of [v.cold_start, v.warm_repeat]) {
      assert.equal(typeof phase.first_action_latency_ms.median, "number");
      assert.ok(phase.first_action_latency_ms.min <= phase.first_action_latency_ms.max);
      assert.equal(typeof phase.necessary_cooldown_ms.median, "number");
      assert.equal(typeof phase.extra_dead_gap_ms.median, "number");
      assert.equal(typeof phase.stop_latency_ms.median, "number");
      assert.equal(typeof phase.agent_mcp_roundtrips.median, "number");
      assert.equal(typeof phase.recorder_own_mcp_calls.median, "number");
      assert.equal(typeof phase.model_wakeups.median, "number");
      assert.equal(typeof phase.say_latency_ms.median, "number");
      assert.equal(typeof phase.modify_latency_ms.median, "number");
      assert.equal(typeof phase.observe_latency_ms.median, "number");
      assert.equal(phase.main_thread_tick_ms, "unmeasured");

      // Host metering stays honestly unmeasured when no authorized host export is supplied
      assert.equal(phase.host_usage.token_input, "unmeasured");
      assert.equal(phase.host_usage.token_output, "unmeasured");
      assert.equal(phase.host_usage.cache_read_tokens, "unmeasured");
      assert.equal(phase.host_usage.cost_usd, "unmeasured");
    }
  }

  // Serialized baseline stalls say/plan_modify behind waiting submit; combined split wait does not
  const baseWarm = report.variants.baseline_serialized.warm_repeat;
  const sepWarm = report.variants.proto_separate_wait.warm_repeat;
  const noRecWarm = report.variants.proto_split_wait_no_recorder.warm_repeat;
  const combWarm = report.variants.combined_split_wait_with_recorder.warm_repeat;

  assert.ok(baseWarm.say_latency_ms.median >= 180, `baseline say must queue behind wait (${baseWarm.say_latency_ms.median}ms)`);
  assert.ok(baseWarm.modify_latency_ms.median >= 180, `baseline modify must queue behind wait (${baseWarm.modify_latency_ms.median}ms)`);
  assert.ok(baseWarm.observe_latency_ms.median < 180, `read-only observe must bypass wait (${baseWarm.observe_latency_ms.median}ms)`);

  assert.ok(sepWarm.say_latency_ms.median < 180, `separate wait must not block say (${sepWarm.say_latency_ms.median}ms)`);
  assert.ok(sepWarm.agent_mcp_roundtrips.median > combWarm.agent_mcp_roundtrips.median,
    "separate wait requires an extra agent tool roundtrip compared to bridge split wait");
  assert.equal(sepWarm.round_trips_to_outcome.median, 2);
  assert.equal(combWarm.round_trips_to_outcome.median, 1);
  assert.equal(combWarm.server_controller_http_calls.median, noRecWarm.server_controller_http_calls.median);
  assert.equal(baseWarm.model_wakeups.median, 1);
  assert.equal(sepWarm.model_wakeups.median, 2, "separate user get_events counts as a second wakeup on ServerRuntime");
  assert.equal(noRecWarm.model_wakeups.median, 1, "split wait continuation matches inline plan_submit wakeup count");
  assert.equal(combWarm.model_wakeups.median, 1);
  assert.equal(baseWarm.server_split_wait_http_calls.median, 0);
  assert.equal(sepWarm.server_split_wait_http_calls.median, 0);
  assert.ok(noRecWarm.server_split_wait_http_calls.median >= 1);
  assert.ok(combWarm.server_split_wait_http_calls.median >= 1);
  assert.equal(baseWarm.server_controller_http_calls.median, 5);
  assert.equal(sepWarm.server_controller_http_calls.median, 6);
  assert.equal(noRecWarm.server_controller_http_calls.median, 5);
  assert.equal(combWarm.server_controller_http_calls.median, 5);
  assert.equal(combWarm.server_controller_http_requests.median,
    combWarm.server_controller_http_calls.median + combWarm.server_split_wait_http_calls.median);

  assert.ok(combWarm.say_latency_ms.median < 180, `combined say must stay responsive (${combWarm.say_latency_ms.median}ms)`);
  assert.ok(combWarm.modify_latency_ms.median < 180, `combined modify must stay responsive (${combWarm.modify_latency_ms.median}ms)`);
  assert.ok(combWarm.observe_latency_ms.median < 180, `combined observe must stay responsive (${combWarm.observe_latency_ms.median}ms)`);
  assert.ok(combWarm.extra_dead_gap_ms.median < baseWarm.extra_dead_gap_ms.median,
    `combined split wait must cut extra dead gap (${combWarm.extra_dead_gap_ms.median} vs ${baseWarm.extra_dead_gap_ms.median})`);

  // Recorder observer separation: attaching telemetry-recorder does NOT change agent roundtrips or wakeups
  assert.equal(noRecWarm.recorder_own_mcp_calls.median, 0);
  assert.ok(combWarm.recorder_own_mcp_calls.median > 0);
  assert.equal(combWarm.agent_mcp_roundtrips.median, noRecWarm.agent_mcp_roundtrips.median);
  assert.equal(combWarm.model_wakeups.median, noRecWarm.model_wakeups.median);

  // Full chained lifecycle assertions on the combined replay run
  const chain = report.combined_chain_checks;
  assert.equal(chain.observer_write_blocked_403, true);
  assert.equal(chain.stop_answered_during_wait, true);
  assert.equal(chain.late_delivery_updated_same_job, true);
  assert.equal(chain.late_delivery_received, 3);
  assert.equal(chain.restart_only_has_new_job, true);
  assert.equal(chain.restart_accepted_plan_submit, true);
  assert.equal(chain.recorder_mcp_source, "server_separated");
  assert.equal(chain.recorder_host_tokens_unmeasured, true);
  assert.equal(chain.aligned_usage_tokens_unmeasured, true);

  // Zero private leakage anywhere in the serialized report or telemetry artifacts
  const serialized = JSON.stringify(report);
  assert.ok(!serialized.includes(CANARY_TOKEN), "report leaked MCP token");
  assert.ok(!serialized.includes("127.0.0.1"), "report leaked loopback URL");
  assert.ok(!serialized.includes("http://"), "report leaked URL");
  assert.ok(!serialized.includes("/mcp/"), "report leaked pairing link");
  assert.ok(!serialized.includes(CANARY_OWNER), "report leaked player identity");
  assert.ok(!serialized.includes(CANARY_CHAT), "report leaked chat text");

  t.diagnostic(JSON.stringify({
    scope: report.verification_scope,
    target_1pct: report.challenge_target_1pct.status,
    variants: Object.fromEntries(expectedVariants.map((k) => [k, {
      cold_ok: report.variants[k].cold_start.denominator,
      warm_ok: report.variants[k].warm_repeat.denominator,
      say_ms: report.variants[k].warm_repeat.say_latency_ms,
      modify_ms: report.variants[k].warm_repeat.modify_latency_ms,
      extra_gap_ms: report.variants[k].warm_repeat.extra_dead_gap_ms,
      stop_ms: report.variants[k].warm_repeat.stop_latency_ms,
      agent_rt: report.variants[k].warm_repeat.agent_mcp_roundtrips,
      rec_calls: report.variants[k].warm_repeat.recorder_own_mcp_calls,
      wakeups: report.variants[k].warm_repeat.model_wakeups,
    }])),
  }));
});

test("spec61 replay accepts explicit authorized host usage export via host-usage-align without guessing", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spec61-usage-"));
  const usagePath = path.join(tmpDir, "usage.json");
  const outPath = path.join(tmpDir, "report.json");
  fs.writeFileSync(usagePath, JSON.stringify({
    overlap_mode: "exclusive",
    turns: [
      { turn_index: 1, input_tokens: 1000, cache_read_tokens: 400, output_tokens: 200, cost_usd: 0.012 },
      { turn_index: 2, input_tokens: 500, cache_read_tokens: 300, output_tokens: 100, cost_usd: 0.008 },
    ],
  }));
  try {
    execFileSync(process.execPath, [
      harnessPath,
      "--warm-repeats", "1",
      "--complete-ms", "220",
      "--usage", usagePath,
      "--out", outPath,
    ], { stdio: "pipe" });
    const parsed = JSON.parse(fs.readFileSync(outPath, "utf8"));
    assert.equal(parsed.supplied_host_usage.effective_overlap_mode, "exclusive");
    assert.equal(parsed.supplied_host_usage.totals.input_tokens, 1500);
    assert.equal(parsed.supplied_host_usage.totals.cache_read_tokens, 700);
    assert.equal(parsed.supplied_host_usage.totals.total_input_tokens, 2200);
    assert.equal(parsed.supplied_host_usage.totals.output_tokens, 300);
    assert.equal(parsed.supplied_host_usage.totals.cost_usd, 0.02);
    // Without a matching metered baseline export, the 1% target MUST still stay unmeasured.
    assert.equal(parsed.challenge_target_1pct.status, "unmeasured (awaiting host-metered live run)");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("spec61 replay rejects unknown CLI flags without writing output", () => {
  assert.throws(() => {
    execFileSync(process.execPath, [harnessPath, "--bogus-flag"], { stdio: "pipe" });
  });
});
