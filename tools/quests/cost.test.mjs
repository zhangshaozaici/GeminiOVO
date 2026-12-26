import { test } from "node:test";
import assert from "node:assert/strict";
import { questCost } from "./cost.mjs";

test("a missed quest counts its work and retries but cannot dilute the cost per verified completion", () => {
  const first = { goals: 1, completed: 0, tools: ["observe", "plan_submit", "observe"],
    http: 4, split: 1, failedSubmissions: 1, corrections: 0, repeatedReads: 1, extraWaits: 1,
    requestBytes: 40, replyBytes: 60, retries: 0, questRows: 3, definitionsBytes: 51, observeMs: 2, offerBytes: 34 };
  const next = { ...first, tools: ["observe", "plan_submit"], completed: 1, failedSubmissions: 0,
    http: 3, repeatedReads: 0, extraWaits: 0, retries: 1, questRows: 1, definitionsBytes: 0 };
  const { total, perSuccess } = questCost([first, next, next], 19);
  assert.equal(total.toolCalls, 7);
  assert.equal(total.http, 10);
  assert.equal(total.questRows, 5);
  assert.equal(total.failedSubmissions, 1);
  assert.equal(total.retries, 2);
  assert.equal(total.repeatedReads, 1);
  assert.equal(total.extraWaits, 1);
  assert.equal(total.observeMs, 6);
  assert.equal(perSuccess.offerBytes, 51);
  assert.equal(total.submitMs, "unmeasured");
  assert.equal(total.withGuidanceBytes, 370);
  assert.equal(perSuccess.http, 5);
  assert.equal(perSuccess.withGuidanceBytes, 185);
  assert.equal(perSuccess.modelTurns, "unmeasured");
  assert.equal(perSuccess.input_tokens, "unmeasured");
  assert.equal(questCost([first], 19).perSuccess.questRows, "unmeasured");
});
