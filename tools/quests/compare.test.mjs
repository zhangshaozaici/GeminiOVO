import test from "node:test";
import assert from "node:assert/strict";
import { replay } from "./compare.mjs";

test("a missed reset is observed on review, unrelated changes and duplicate notices do not add reads", async () => {
  const results = {};
  for (const strategy of ["notification", "review", "hybrid"]) {
    const progress = new Uint8Array(32768);
    let reads = 0;
    const result = await replay(strategy, {
      disturb(round, completed) {
        progress[round] ^= 1; // Another quest changes every round.
        if (completed != null) progress[0] = Number(completed);
      },
      read() {
        reads++;
        return Boolean(progress[0]);
      }
    });
    results[strategy] = { reads, ...result };
  }
  assert.deepEqual(results.notification, { reads: 4, delays: [0, null, null, 0] });
  assert.deepEqual(results.review, { reads: 9, delays: [1, 1, 1, 1] });
  assert.deepEqual(results.hybrid, { reads: 8, delays: [0, 5, 0, 0] });
});
