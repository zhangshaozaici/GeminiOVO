import test from "node:test";
import assert from "node:assert/strict";
import { summarizeJourney } from "./verify-journey.mjs";

test("a corrected goal includes its failed submission and the entire session pays for the skill once", () => {
  const sample = { goals: 2, completed: 1, failedSubmissions: 1, corrections: 1,
    tools: ["plan_submit", "observe", "plan_submit"], http: 5, requestBytes: 81, replyBytes: 319 };
  const result = summarizeJourney([sample, { goals: 1, completed: 1, failedSubmissions: 0, corrections: 0,
    tools: ["plan_submit", "get_events"], http: 3, requestBytes: 50, replyBytes: 250 }], 120);
  assert.equal(result.completed, 2);
  assert.equal(result.goals, 3);
  assert.equal(result.total.failedSubmissions, 1);
  assert.equal(result.total.toolCalls, 5);
  assert.equal(result.total.reobservations, 1);
  assert.equal(result.total.continuations, 1);
  assert.equal(result.total.corrections, 1);
  assert.equal(result.total.http, 8);
  assert.equal(result.total.toolBytes, 700);
  assert.equal(result.total.withSkillBytes, 820);
  assert.equal(result.perSuccess.toolCalls, 2.5);
  assert.equal(result.perSuccess.http, 4);
  assert.equal(result.perSuccess.withSkillBytes, 410);
  for (const view of [result.total, result.perSuccess]) {
    for (const key of ["modelTurns", "input_tokens", "cache_read_tokens", "output_tokens", "total_tokens", "cost_usd"])
      assert.equal(view[key], "unmeasured");
  }
});

test("inclusive and exclusive cache exports agree, contradictory records never earn a token total", () => {
  const sample = { goals: 2, completed: 2, failedSubmissions: 0, corrections: 0, tools: ["plan_submit"],
    http: 2, requestBytes: 20, replyBytes: 10 };
  const row = { input_tokens: 100, cache_read_tokens: 70, output_tokens: 10, cost_usd: 0.02 };
  const inclusive = summarizeJourney([sample], 1, [row], "inclusive");
  const exclusive = summarizeJourney([sample], 1, [{ ...row, input_tokens: 30 }], "exclusive");
  for (const result of [inclusive, exclusive]) {
    assert.equal(result.total.modelTurns, 1);
    assert.equal(result.total.total_input_tokens, 100);
    assert.equal(result.total.uncached_input_tokens, 30);
    assert.equal(result.perSuccess.total_tokens, 55);
    assert.equal(result.perSuccess.cost_usd, 0.01);
  }
  const conflict = summarizeJourney([{ ...sample, completed: 0 }], 1, [{ ...row, overlap_mode: "exclusive" }], "inclusive");
  assert.equal(conflict.cacheOverlap, "unknown");
  assert.equal(conflict.total.total_tokens, "unmeasured");
  assert.equal(conflict.perSuccess.toolCalls, "unmeasured");
});

test("report controller pauses, manual route choices, bridge waits and observer traffic separately", () => {
  const sample = { goals: 1, completed: 1, failedSubmissions: 0, corrections: 0,
    tools: ["plan_submit"], requestBytes: 150, replyBytes: 500, http: 2, split: 1, samplingCalls: 22,
    manualApproaches: 1, routeCorrections: 0, idleMs: 0, completionMs: 840, searches: 2, replans: 1 };
  const { total } = summarizeJourney([sample, { ...sample, manualApproaches: 0, idleMs: 120, completionMs: 990 }], 0);
  assert.equal(total.toolCalls, 2);
  assert.equal(total.split, 2);
  assert.equal(total.samplingCalls, 44);
  assert.equal(total.manualApproaches, 1);
  assert.equal(total.routeCorrections, 0);
  assert.equal(total.idleMs, 120);
  assert.equal(total.completionMs, 1830);
  assert.equal(total.searches, 4);
  assert.equal(total.replans, 2);
});
