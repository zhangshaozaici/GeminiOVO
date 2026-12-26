import assert from "node:assert/strict";

const pos = { x: 0, y: -60, z: 2 };
const tap = { id: "one", type: "left_click_block", pos, face: "north", auto_approach: false,
  aim: { u: 0.5, v: 0.75 }, empty_hand: true };

async function act(call, request_id, step = tap, break_budget = 0) {
  const job = await call("plan_submit", { request_id, wait_s: 6,
    steps: [step], budget: { break_budget, place_budget: 0 } });
  return call("plan_query", { job_id: job.job_id });
}

export async function verifyTap({ call, check, consoleCmd, probe }) {
  const description = await call("observe", { scope: "actions", query: tap.type });
  assert.ok(description.actions.actions.some(a => a.type === tap.type && a.example?.type === tap.type));
  consoleCmd("tp @a 0.5 -60 0.5");
  consoleCmd("gamerule randomTickSpeed 0");
  consoleCmd("setblock 0 -60 2 minecraft:redstone_ore");
  assert.match((await probe("tap")).state, /lit=false/);
  const lit = await act(call, "light");
  assert.equal(lit.status, "completed", lit.detail);
  const after = await probe("tap");
  assert.match(after.state, /redstone_ore.*lit=true/);
  assert.equal(after.actions, "START,ABORT");
  assert.equal(lit.remaining_break_budget, 0);
  assert.deepEqual(lit.receipt.operations.map(o => [o.kind, o.effects]), [[tap.type, "confirmed"]]);
  check(true, "one native left press and release lights the ore without mining it");
  consoleCmd("setblock 0 -60 2 minecraft:dirt");
  const dirt = await probe("tap");
  const ordinary = await act(call, "ordinary");
  assert.equal(ordinary.status, "completed", ordinary.detail);
  assert.deepEqual(ordinary.receipt.operations.map(o => [o.kind, o.effects]), [[tap.type, "none"]]);
  assert.deepEqual(await probe("tap"), { ...dirt, actions: "START,ABORT" });
  assert.ok((await probe("mining")).ticks > 0);
  await act(call, "settled", { id: "idle", type: "wait", ticks: 12 });
  assert.equal((await probe("mining")).ticks, 0, "no continuing destroy progress after release");
  const mined = await act(call, "mine", { id: "mine", type: "break_block", pos, auto_approach: false }, 1);
  assert.equal(mined.status, "completed", mined.detail);
  assert.equal(mined.remaining_break_budget, 0);
  assert.deepEqual(await probe("tap"), { state: "Block{minecraft:air}", actions: "START,STOP" });
  assert.ok((await probe("mining")).ticks > 1, "held breaks do advance across ticks");
  check(true, "an ordinary tap reports no change and the next held break finishes independently");

  consoleCmd("setblock 0 -60 2 minecraft:slime_block");
  const slime = await probe("tap");
  assert.match(slime.state, /slime_block/);
  const denied = await act(call, "no-budget");
  assert.notEqual(denied.status, "completed");
  assert.match(denied.detail, /break_budget/);
  assert.deepEqual(await probe("tap"), slime);
  await call("protection", { action: "set_zone", name: "tap", min: pos, max: pos });
  const blocked = await call("plan_submit", { request_id: "protected", wait_s: 3, steps: [tap], budget: { break_budget: 1 } });
  assert.notEqual(blocked.status, "completed");
  assert.deepEqual(await probe("tap"), slime);
  await call("protection", { action: "remove_zone", name: "tap" });
  check(true, "budget and protection denials precede even the first native press");

  const instant = await act(call, "instant", tap, 2);
  assert.equal(instant.status, "completed", instant.detail);
  assert.equal(instant.remaining_break_budget, 1);
  assert.deepEqual(instant.receipt.operations.map(o => [o.kind, o.effects]), [[tap.type, "confirmed"]]);
  const destroyed = await probe("tap");
  assert.equal(destroyed.state, "Block{minecraft:air}");
  assert.equal(destroyed.actions, "START");
  assert.equal((await act(call, "instant", tap, 2)).job_id, instant.job_id);
  assert.equal((await probe("tap")).actions, "");
  check(true, "one authorized instant break uses one budget unit and a replay never presses again");

  consoleCmd("kill @e[type=item]");
  consoleCmd("setblock 0 -60 2 minecraft:redstone_ore");
  const fixed = { ...tap, empty_hand: false, item_id: "minecraft:stick" };
  for (const id of ["tap_cancel", "tap_wall"]) {
    consoleCmd('item replace entity @a weapon.mainhand with minecraft:stick{Sample:"' + id + '"}');
    const initial = await probe("tap");
    const job = await act(call, id, fixed, 1);
    const actual = await probe("tap");
    assert.deepEqual(actual, { ...initial, actions: "START,ABORT" }, id);
    assert.equal(job.status, "failed", job.detail);
    assert.equal(job.remaining_break_budget, 1);
    assert.ok((await probe("mining")).ticks > 0);
    await act(call, id + "-after", { id: "idle", type: "wait", ticks: 5 });
    assert.equal((await probe("mining")).ticks, 0);
    check(true, id + " during the Forge press blocks the attack and leaves no mining in progress");
  }
}

export async function verifyTapAreas({ call, check, consoleCmd, probe }) {
  consoleCmd("tp @a 0.5 -60 0.5");
  consoleCmd("setblock 0 -60 2 functionalstorage:oak_2[subfacing=north]");
  consoleCmd("item replace entity @a hotbar.0 with minecraft:apple 8");
  consoleCmd("item replace entity @a hotbar.1 with minecraft:carrot 6");
  const target = await probe("tap");
  assert.match(target.state, /functionalstorage:oak_2.*subfacing=north/);
  await probe("stock");
  consoleCmd("clear @a");
  assert.deepEqual(await probe("storage"), { slot0: "apple/8", slot1: "carrot/6" });
  for (const [id, v, expected] of [
    // The two north-facing hitboxes are indexed from the bottom (slot 0 ends at y=7/16).
    ["bottom", 0.25, { slot0: "apple/7", slot1: "carrot/6", bag0: "apple/1" }],
    ["top", 0.75, { slot0: "apple/7", slot1: "carrot/5", bag0: "apple/1", bag1: "carrot/1" }]
  ]) {
    const job = await act(call, id, { ...tap, aim: { u: 0.5, v, tolerance: 0.035 } });
    assert.equal(job.status, "completed", job.detail);
    assert.deepEqual(await probe("tap"), { ...target, actions: "START,ABORT" });
    assert.deepEqual(await probe("storage"), expected, id);
    assert.deepEqual(job.receipt.operations.filter(o => o.kind === tap.type).map(o => o.effects), ["confirmed"]);
    assert.equal(job.remaining_break_budget, 0);
    check(true, id + " click changes exactly the intended slot and the player's inventory with the block intact");
    await act(call, id + "-cooldown", { id: "idle", type: "wait", ticks: 5 });
  }
}
