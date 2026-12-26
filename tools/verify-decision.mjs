import { setTimeout as sleep } from "node:timers/promises";

// Reuse the one-write, one-blocker world checked by verifyFeedback. Read through direct HTTP MCP.
export async function verifyDecision({ call, check, command, query, item, dirt, cells, key, after }) {
  const args = { scope: "decision", watch_items: [item, dirt], include_menu: true, compact: true, after };
  const first = await call("observe", { ...args, want_delta: true });
  const job = first.job;
  const status = await call("companion_status");
  const menu = (await call("observe", { scope: "menu" })).menu;
  check(first.selection === "settled" && first.job_state === "known" && job.job_id === query.job_id &&
    job.plan_rev === query.plan_rev && job.receipt_version === query.receipt_version &&
    job.captured_at_tick === query.captured_at_tick && first.observed_at_tick >= job.captured_at_tick &&
    job.status === "failed" && job.step_input.actual_block === dirt && key(job.step_input.pos) === key(cells[1]) &&
    job.remaining_place_budget === 2 && first.inventory_counts[item] === 2 && first.inventory_counts[dirt] === 0 &&
    first.menu.menu_open === menu.menu_open && key(first.position) === key(status.position) && first.cursor >= after &&
    !first.inventory && !first.owner_uuid && !first.companion_uuid && !job.receipt && !job.decision_trace,
    "decision matches the original receipt, independent world cells, main inventory and window");

  const pos = cells[2];
  command("setblock " + key(pos) + " minecraft:chest");
  command("item replace entity @a weapon.offhand with " + item + " 5");
  for (let i = 0; i < 50; i++) {
    if ((await call("observe", { scope: "container", block_pos: pos })).container.block_id === "minecraft:chest") break;
    await sleep(50);
  }
  const prior = { wait_mode: "attention", job_id: job.job_id, watch_items: [item, dirt], after, compact: true };
  const beforeWindow = (await call("get_events", { ...prior, want_delta: true })).brief_state;
  const open = await call("plan_submit", { request_id: "decision-window",
    steps: [{ id: "open", type: "open_container", pos }, { id: "hold", type: "wait", ticks: 300 }] });
  let window;
  for (let i = 0; i < 80; i++) {
    window = (await call("observe", { scope: "menu" })).menu;
    if (window.menu_open && window.open_pos) break;
    await sleep(50);
  }
  const active = await call("observe", { ...args, base_id: first.snapshot_id });
  const previous = await call("observe", { ...args, job_id: job.job_id });
  check(active.mode === "full" && active.selection === "active" && active.job.job_id === open.job_id &&
    active.menu.state === "known" && active.menu.menu_open && !active.menu.slots &&
    window.menu_open && active.menu.menu_generation === window.menu_generation &&
    active.menu.container_id === window.container_id && active.off_hand.count === 5 && active.inventory_counts[item] === 2 &&
    previous.selection === "explicit" && previous.job.job_id === query.job_id && previous.job.receipt_version === job.receipt_version,
    "decision switches jobs without reusing the previous baseline or counting offhand, and matches the open menu");
  const afterWindow = (await call("get_events", { ...prior, base_id: beforeWindow.snapshot_id })).brief_state;
  check(afterWindow.mode === "full" && afterWindow.job.job_id === job.job_id,
    "the same job and stock selection cannot reuse a wait snapshot after a menu change");
  const waiting = (await call("get_events", { wait_s: 0 })).brief_state;
  check(waiting.mode === "full" && waiting.job.job_id === open.job_id && !waiting.inventory_counts,
    "switching the watched job replaces the previous confirmed baseline and stock selection");
  await call("protection", { action: "set_private_chest", pos });
  const redacted = await call("observe", { ...args, base_id: active.snapshot_id });
  check(redacted.mode === "full" && redacted.job_state === "unreadable" &&
    !redacted.job.step && !redacted.job.step_id && !redacted.job.recent_op &&
    redacted.menu.state === "unreadable" && !redacted.menu.carried && !redacted.menu.slots,
    "revoking access invalidates a decision baseline and conceals both the original target and the window");
  const denied = (await call("get_events", { wait_s: 0, ack_snapshot: waiting.snapshot_id })).brief_state;
  check(denied.mode === "full" && denied.job.job_id === open.job_id && !denied.job.step_id &&
    !denied.job.step_input && !denied.job.recent_op && !denied.job.detail && !denied.job.blocking_ops,
    "wait recovery after revocation cannot disclose old steps, operations or targets");
  await call("stop", { reason: "decision test cleanup" });
  await call("protection", { action: "remove_private_chest", pos });
  command("item replace entity @a weapon.offhand with minecraft:air");
  command("setblock " + key(pos) + " minecraft:air");
  return open.job_id;
}

export async function verifyDecisionObserver({ call, check, jobId, after }) {
  const args = { scope: "decision", job_id: jobId, after };
  const event = state => state.events.find(e => e.type === "plan_stopped" && e.invalidated_job_id === jobId);
  const first = await call("observe", args);
  const again = await call("observe", args);
  const missing = await call("observe", { scope: "decision", job_id: "expired" });
  const status = await call("companion_status");
  check(first.job.status === "stopped" && first.job.job_id === jobId && event(first) &&
    event(first).seq === event(again)?.seq && !status.active_job_id && !missing.job && missing.job_state === "stale",
    "observer can reread an interruption without taking control, advancing events or starting a task");
}
