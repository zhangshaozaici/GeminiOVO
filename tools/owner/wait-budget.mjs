import assert from "node:assert/strict";

// A passive wait can be interrupted. If nobody interrupts it, the next input
// still requires its own authorization, even with material in hand.
export async function verifyWaitBudget({ call, check, probe, consoleCmd }) {
  consoleCmd("tp @a 0.5 -60 0.5");
  consoleCmd("setblock 2 -60 2 air");
  consoleCmd("item replace entity @a weapon.mainhand with minecraft:bricks");
  const before = await probe();
  assert.ok(before.bricks >= 1 && before.tile2 === "Block{minecraft:air}");
  const accepted = await call("plan_submit", { request_id: "wait-without-place", wait_s: 4,
    steps: [{ id: "pause", type: "wait", ticks: 5 },
      { id: "place", type: "place_block", pos: { x: 2, y: -60, z: 2 }, item_id: "minecraft:bricks", face: "up" }] });
  const end = await call("plan_query", { job_id: accepted.job_id });
  assert.deepEqual(await probe(), before);
  check(end.completed_steps === 1 && end.status === "paused" && end.pause_reason === "budget_exhausted" &&
    end.remaining_place_budget === 0 && end.receipt.operations.length === 0,
    "a passive wait completes before the zero placement budget prevents the next input");
}
