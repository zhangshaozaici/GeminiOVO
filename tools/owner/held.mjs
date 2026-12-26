import assert from "node:assert/strict";
import { verifyTools } from "./tools.mjs";

const pos = { x: 0, y: -61, z: 2 };

async function activeHand(probe, min = 1) {
  for (let i = 0; i < 40; i++) {
    const hand = await probe("hand");
    if (hand.active && hand.ticks >= min) return hand;
  }
  throw Error("Expected sustained native use");
}

async function verifyUse({ probe, call, check, consoleCmd }, item, type) {
  consoleCmd("tp @a 0.5 -60 0.5");
  consoleCmd("item replace entity @a weapon.mainhand with " + item);
  const request_id = type + "-" + item.split(":")[1].split("{")[0];
  const cursor = (await call("get_events")).cursor;
  const job = await call("plan_submit", { request_id,
    steps: [{ id: "hold", type, pos, use_ticks: 24 }] });
  const first = await activeHand(probe);
  assert.equal(first.active, true, request_id + " starts native use");
  const next = await probe("hand");
  assert.ok(next.active && next.hand === "MAIN_HAND" && next.ticks > first.ticks);
  const waiting = await call("get_events", { after: cursor, job_id: job.job_id,
    wait_mode: "attention", wait_s: 5, brief_state: true });
  const done = await call("plan_query", { job_id: job.job_id });
  assert.equal(done.status, "completed");
  assert.equal((await probe("hand")).active, false);
  const idle = await call("get_events", { after: waiting.cursor, wait_s: 4, wait_mode: "initiative" });
  check(idle.events.some(e => e.type === "idle_scene" && e.scene_id), request_id + " releases before returning to idle");
}

export async function verifyHeld(ctx) {
  await verifyUse(ctx, "minecraft:shield", "use_block");
  const { call, probe, check, consoleCmd } = ctx;
  consoleCmd('summon armor_stand 0.5 -60 2.5 {NoGravity:1b,Tags:["hold_target"]}');
  consoleCmd('item replace entity @a weapon.mainhand with minecraft:shield{Sample:"entity_hold"}');
  const interact = { id: "interact", type: "use_entity", entity_type: "minecraft:armor_stand", use_ticks: 20 };
  for (const replace of [false, true]) {
    const entityJob = await call("plan_submit", { request_id: "interact-" + replace, steps: [interact] });
    await activeHand(probe, 3);
    if (replace) assert.ok((await probe("replace")).active);
    await call("get_events", { after: entityJob.next_cursor, job_id: entityJob.job_id, wait_mode: "attention", wait_s: 4 });
    const result = await call("plan_query", { job_id: entityJob.job_id });
    assert.equal(result.status, replace ? "failed" : "completed");
    assert.equal(result.receipt.operations.length, 1);
    assert.equal(result.receipt.operations[0].kind, "use_entity");
    assert.equal(result.receipt.operations[0].effects, "confirmed");
    assert.equal((await probe("hand")).active, replace);
    if (replace) await probe("end");
  }
  check(true, "an entity press owns the native use it started and leaves a replacement input alone");
  consoleCmd("kill @e[tag=hold_target]");
  consoleCmd("item replace entity @a weapon.mainhand with minecraft:bow");
  consoleCmd("item replace entity @a weapon.offhand with minecraft:arrow 3");
  const job = await call("plan_submit", { request_id: "interrupted",
    steps: [{ id: "draw", type: "use_block", pos, use_ticks: 32 }] });
  assert.equal((await activeHand(probe, 5)).item, "bow");
  assert.ok((await probe("replace")).active);
  await call("get_events", { after: job.next_cursor, job_id: job.job_id, wait_mode: "attention", wait_s: 4 });
  const replaced = await probe("hand");
  assert.equal((await call("plan_query", { job_id: job.job_id })).status, "failed");
  check(replaced.active && replaced.arrows === 3, "same bow held by a new input stays active and spends no arrow");
  await probe("end");
  const original = await probe("hand");
  const draw = { id: "draw", type: "use_block", pos, use_ticks: 60 };
  const interrupted = await call("plan_submit", { request_id: "preempt", steps: [draw] });
  assert.equal((await activeHand(probe, 6)).item, "bow");
  const urgent = await call("plan_submit", { request_id: "urgent", priority: "urgent", wait_s: 6,
    steps: [{ id: "turn", type: "look_at", pos }] });
  assert.equal(urgent.status, "completed");
  const after = await probe("hand");
  check(!after.active && after.arrows === 3 && after.launches === 0 && after.starts === original.starts + 1,
    "preemption cancels a drawn bow without launching, consuming or restarting");
  assert.equal((await call("plan_query", { job_id: interrupted.job_id })).status, "failed");
  const released = await call("plan_submit", { request_id: "release", wait_s: 5,
    budget: { place_budget: 1, break_budget: 0 },
    steps: [{ ...draw, use_ticks: 20 }, { id: "then", type: "look_at", pos }] });
  const fired = await probe("hand");
  assert.equal(released.status, "completed");
  assert.ok(!fired.active && fired.launches === 1 && fired.arrows === 2 && fired.starts === after.starts + 1);
  const result = await call("plan_query", { job_id: released.job_id });
  assert.equal(result.remaining_place_budget, 1);
  const clicks = result.receipt.operations.filter(op => op.kind === "use_block");
  assert.equal(clicks.length, 1);
  check(clicks[0].effects === "confirmed" && clicks[0].settled_at_tick > clicks[0].issued_at_tick,
    "one release with one confirmed use on the initiating job before advancing");
  const cancelled = await call("plan_submit", { request_id: "cancel", wait_s: 5,
    steps: [{ ...draw, use_ticks: 18, end_mode: "cancel" }] });
  const safe = await probe("hand");
  check(cancelled.status === "completed" && !safe.active && safe.launches === fired.launches
    && safe.arrows === fired.arrows && safe.starts === fired.starts + 1,
    "explicit cancellation ends one sustained use without another arrow or press");
  for (const [reason, perturbation] of [
    ["switch", "item replace entity @a weapon.mainhand with minecraft:bow{Damage:2}"],
    ["target", "setblock 0 -61 2 minecraft:stone"],
    ["obstacle", "fill 0 -60 1 0 -58 1 minecraft:stone"]
  ]) {
    const started = await call("plan_submit", { request_id: reason, steps: [draw] });
    const holding = await activeHand(probe, 6);
    consoleCmd(perturbation);
    await call("get_events", { after: started.next_cursor, job_id: started.job_id, wait_mode: "attention", wait_s: 5 });
    const end = await probe("hand");
    assert.equal((await call("plan_query", { job_id: started.job_id })).status, "failed");
    check(!end.active && end.arrows === holding.arrows && end.launches === holding.launches && end.starts === holding.starts,
      reason + " interrupts the original use without release or retry");
  }
  consoleCmd("fill 0 -60 1 0 -58 1 minecraft:air");
  consoleCmd("item replace entity @a hotbar.1 with minecraft:bricks 2");
  const select = hotbar_slot => ({ type: "select_hotbar", hotbar_slot, id: "slot" + hotbar_slot });
  const stopPlan = { request_id: "stop", budget: { place_budget: 1, break_budget: 0 },
    steps: [select(1), { id: "place", type: "use_block", pos: { ...pos, x: 1 }, face: "up" }, select(0), draw] };
  const stopJob = await call("plan_submit", stopPlan);
  const active = await activeHand(probe, 6);
  assert.equal(active.item, "bow");
  await call("stop");
  const stopped = await call("plan_query", { job_id: stopJob.job_id });
  const now = await probe("hand");
  const actual = await probe();
  assert.equal(stopped.status, "stopped");
  assert.ok(!now.active && now.arrows === active.arrows && now.launches === active.launches && now.starts === active.starts);
  check(actual.tile1 === "Block{minecraft:bricks}" && actual.bricks === 1 && stopped.remaining_place_budget === 0
    && stopped.receipt.operations.filter(op => op.kind === "use_block" && op.effects === "confirmed").length === 1,
    "stop ends the current press and keeps exactly one verified placement debit");
  await verifyUse(ctx, "minecraft:shield", "use_item");
  consoleCmd("item replace entity @a weapon.mainhand with minecraft:golden_apple 2");
  const eaten = await call("plan_submit", { request_id: "natural", wait_s: 6,
    steps: [{ id: "food", type: "use_block", pos, use_ticks: 100 }] });
  const ended = await probe("hand");
  const food = await call("plan_query", { job_id: eaten.job_id });
  check(eaten.status === "completed" && !ended.active && ended.count === 1 &&
    food.receipt.operations.length === 1 && food.receipt.operations[0].effects === "confirmed",
    "natural completion consumes one item and does not start another press");
  await verifyTools(ctx);
}

export async function verifyModded(ctx) {
  await verifyUse(ctx, "mysticalagriculture:watering_can{Water:1b}", "use_block");
}
