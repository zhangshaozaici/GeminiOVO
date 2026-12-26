import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { withBridge } from "./verify-feedback.mjs";

async function verifySplitWait({ call, probe, check, switchSession }) {
  await switchSession("split-wait");
  await probe("stop");
  const prior = await call("get_events");
  const stop = prior.events.findLast(e => e.type === "plan_stopped");
  const submit = (request_id, ticks, after) => call("plan_submit", { request_id, wait_s: 0, after,
    steps: [{ id: "hold", type: "wait", ticks }] });
  const resume = job => call("get_events", { after: job.next_cursor, job_id: job.job_id,
    wait_mode: "attention", wait_s: 4, brief_state: true });
  const fresh = await submit("split-new", 8);
  const done = await resume(fresh);
  check(stop && fresh.next_cursor === prior.cursor && done.brief_state.job.status === "completed" &&
    done.events.every(e => e.seq > prior.cursor), "a new split wait starts before admission and sleeps past earlier stops");

  const next = await submit("split-explicit", 200, prior.cursor);
  const waiting = resume(next);
  await sleep(100);
  await probe("message");
  const woken = await waiting;
  const message = woken.events.find(e => e.type === "owner_chat" && e.trusted_owner);
  const unread = await call("get_events", { wait_s: 0 });
  check(next.next_cursor === prior.cursor && woken.events.some(e => e.type === "plan_completed" && e.job_id === fresh.job_id) &&
    message?.seq > done.cursor && unread.events.some(e => e.seq === message.seq) && unread.events.some(e => e.seq === stop.seq),
    "an explicit split cursor preserves intervening results and a new owner message wakes without acknowledging either batch");
  await call("stop");
}

export async function verifyEventReader({ call, rpc, check, probe, switchSession, home, consoleCmd }) {
  await verifySplitWait({ call, probe, check, switchSession });
  await switchSession("reader");
  const read = (args = {}) => call("get_events", { wait_s: 0, ...args });
  const beginning = (await read()).cursor;
  await probe("message");
  const explicit = await read({ after: beginning });
  const first = await read({ ack_cursor: beginning });
  const lost = await read();
  const owner = batch => batch.events.filter(e => e.type === "owner_chat").map(e => e.seq);
  assert.equal(owner(explicit).length, 1);
  assert.deepEqual(owner(first), owner(explicit));
  assert.deepEqual(owner(lost), owner(explicit));
  const plan = { request_id: "reader-accepted", steps: [{ id: "hold", type: "wait", ticks: 200 }] };
  const submit = async (name, args) => (await rpc("tools/call", { name, arguments: args })).structuredContent;
  assert.equal((await submit("plan_submit", plan)).error_code, "STALE_INTENT");
  const accepted = await call("plan_submit", { ...plan, ack_cursor: first.cursor });
  assert.deepEqual(owner(await read({ ack_cursor: beginning })), []);
  assert.deepEqual(owner(await read({ after: beginning })), owner(first));
  check(accepted.job_id && (await read()).brief_state.job.job_id === accepted.job_id,
    "only an acknowledged batch authorizes the decision and delayed acknowledgments cannot rewind it");
  const tail = { job_id: accepted.job_id, expected_rev: accepted.plan_rev, ack_cursor: beginning,
    tail_steps: [{ id: "later", type: "wait", ticks: 10 }] };
  assert.equal((await submit("plan_modify", tail)).error_code, "STALE_INTENT");
  const pick = await read({ job_id: accepted.job_id, watch_items: ["minecraft:feather"] });
  assert.deepEqual((await read()).brief_state.inventory_counts, { "minecraft:feather": 0 });
  const current = (await read({ ack_cursor: pick.cursor })).cursor;
  const polls = [read({ wait_s: 8 }), read({ wait_s: 8 })];
  await sleep(200);
  const busy = await read({ wait_s: 1 });
  await probe("message");
  const [early, late] = await Promise.all(polls);
  assert.ok(busy.long_poll_busy && busy.cursor === pick.cursor && busy.events.length === 0);
  assert.equal(owner(early).length, 1);
  assert.deepEqual(owner(early), owner(late));
  assert.deepEqual(owner(early), owner(await read()));
  assert.equal((await submit("plan_modify", { ...tail, ack_cursor: current })).error_code, "STALE_INTENT");
  const ahead = await read({ after: Number.MAX_SAFE_INTEGER });
  assert.ok(ahead.resync_required && ahead.earliest_seq > 0 && ahead.cursor < Number.MAX_SAFE_INTEGER);
  await switchSession("reconnected-reader");
  assert.equal((await submit("get_events", { ack_cursor: early.cursor })).error_code, "INVALID_PARAMS");
  check(owner(await read()).includes(owner(early)[0]),
    "busy waits, concurrent reads, a cursor ahead of the world and reconnect all preserve a new owner message");
  await call("stop", {});
  await verifyCursor({ call, home, switchSession, check, command: consoleCmd });
  await switchSession("resync-reader");
  const prior = await read();
  const waiting = await call("plan_submit", { ...plan, request_id: "lost-stop", ack_cursor: prior.cursor });
  await probe("stop");
  await probe("overflow");
  await probe("message");
  const gap = await read();
  assert.ok(gap.resync_required && gap.earliest_seq > prior.cursor + 1 && gap.cursor >= gap.earliest_seq);
  assert.equal(gap.brief_state.job.job_id, waiting.job_id);
  assert.equal((await call("plan_query", { job_id: waiting.job_id })).status, "stopped");
  const recovery = await read({ after: gap.earliest_seq - 1 });
  assert.ok(!recovery.resync_required && owner(recovery).length === 1);
  const cleared = await read({ ack_cursor: recovery.cursor });
  check(!cleared.resync_required && !cleared.brief_state?.job && !owner(cleared).length,
    "a gap spanning a stop recovers from the earliest retained event and retires the confirmed settled task");
  const { verifySnapshotEvents } = await import("./verify-snapshots.mjs");
  await verifySnapshotEvents({ read, probe, check, switchSession, job_id: waiting.job_id });
}

export async function verifyCursor({ home, call, switchSession, check, command }) {
  const item = "minecraft:birch_planks";
  command("give @a " + item + " 3");
  const stock = async () => (await call("observe", { scope: "inventory", item_filter: item }))
    .inventory.reduce((n, stack) => n + stack.count, 0);
  for (let n = 0; n < 50 && await stock() !== 3; n++) await sleep(50);
  assert.equal(await stock(), 3);
  async function run(tool, transport) {
    const start = await tool("get_events", {});
    const accepted = await tool("plan_submit", { request_id: "continue-" + transport,
      after: start.cursor, ack_cursor: start.cursor, wait_s: 0.1, watch_items: [item],
      steps: [{ id: "hold", type: "wait", ticks: 300 }] });
    const continued = await tool("get_events", { wait_s: 0.1 });
    check(continued.brief_state?.job?.job_id === accepted.job_id &&
      continued.brief_state.job.receipt_version >= accepted.brief_state.job.receipt_version &&
      continued.brief_state.inventory_counts?.[item] === await stock(),
      transport + " continues the submitted task and watched main inventory with wait_s alone");
    const other = "minecraft:coal";
    const urgent = await tool("plan_submit", { request_id: "interrupt-" + transport, priority: "urgent",
      ack_cursor: continued.cursor, watch_items: [other], steps: [{ id: "short", type: "wait", ticks: 10 }] });
    const end = await tool("get_events", { wait_s: 4 });
    assert.equal(end.brief_state.job.job_id, urgent.job_id);
    assert.equal(end.brief_state.job.status, "completed");
    assert.deepEqual(end.brief_state.inventory_counts, { [other]: 0 });
    const resume = await tool("get_events", { wait_s: 0.1, ack_cursor: end.cursor });
    check(resume.brief_state?.job?.job_id === accepted.job_id && resume.brief_state.inventory_counts?.[item] === 3 &&
      !(other in resume.brief_state.inventory_counts), transport + " restores the interrupted task and its own stock");
    const waiting = tool("get_events", { wait_s: 10 });
    await sleep(150);
    const stop = await tool("stop", {});
    const interrupted = await waiting;
    check(stop.invalidated_job_id === accepted.job_id && interrupted.brief_state.job.status === "stopped" &&
      interrupted.events.some(e => e.type === "plan_stopped" && e.invalidated_job_id === accepted.job_id),
      transport + " stops an automatic wait on the same task");
    const final = await tool("plan_query", { request_id: "continue-" + transport });
    assert.equal(final.job_id, accepted.job_id);
    assert.equal(final.status, "stopped");
    if (transport !== "direct") return;
    const idle = batch => batch.events.findLast(e => e.type === "idle_scene");
    const first = await tool("get_events", { wait_mode: "initiative", ack_cursor: interrupted.cursor, wait_s: 4 });
    assert.ok(idle(first)?.scene_id);
    const quiet = await tool("get_events", { ack_cursor: first.cursor, wait_s: 0.1 });
    assert.ok(!idle(quiet) && !quiet.brief_state?.job);
    const { x, y, z } = (await tool("companion_status", {})).position;
    command("summon item " + [x + 5, y, z].join(" ") +
      ' {Tags:["reader"],Item:{id:"minecraft:clay_ball",Count:3b},PickupDelay:0s}');
    const change = await tool("get_events", { wait_s: 3 });
    const scene = idle(change);
    check(scene?.scene_id && scene.scene_id !== idle(first).scene_id && scene.drops?.["minecraft:clay_ball"] === 3,
      "only an opted-in idle reader continues initiative with the new visible candidates");
    const chosen = await tool("plan_submit", { request_id: "reader-initiative", scene_id: scene.scene_id,
      ack_cursor: change.cursor, steps: [{ id: "look", type: "look_at", pos: { x: x + 5, y, z } }] });
    assert.ok(chosen.job_id);
    await tool("stop", {});
    command("kill @e[type=item,tag=reader]");
    const stopped = await tool("get_events", { wait_s: 0 });
    const still = await tool("get_events", { ack_cursor: stopped.cursor, wait_s: 1.2 });
    check(!idle(still), "acknowledging a stop does not reactivate idle initiative");
  }
  await run(call, "direct");
  await switchSession("geminiovo-telemetry-recorder");
  await withBridge(home, bridge => run(bridge, "stdio"));
  command("clear @a " + item);
  for (let n = 0; n < 50 && await stock() !== 0; n++) await sleep(50);
  assert.equal(await stock(), 0);
}
