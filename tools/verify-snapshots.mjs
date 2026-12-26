import assert from "node:assert/strict";

export async function verifySnapshotEvents({ read, probe, check, switchSession, job_id }) {
  const first = await read({ job_id, compact: true, want_delta: true });
  const base = first.brief_state.snapshot_id;
  await probe("message");
  const message = await read({ job_id, ack_snapshot: base, ack_cursor: first.cursor });
  const chat = message.events.find(e => e.type === "owner_chat");
  const replay = await read({ job_id });
  check(chat?.trusted_owner && replay.events.some(e => e.seq === chat.seq) &&
    [message, replay].every(batch => batch.brief_state.mode === "unchanged" && batch.brief_state.base_id === base),
    "unchanged job facts still carry unacknowledged owner messages on the packaged server");
  await probe("stop");
  const stopped = await read({ job_id, ack_cursor: message.cursor });
  check(stopped.brief_state.mode === "unchanged" && stopped.events.some(e => e.type === "plan_stopped") &&
    stopped.events.every(e => e.seq > message.cursor), "a fresh stop survives an unchanged result without old messages");
  const quiet = await read({ job_id, ack_cursor: stopped.cursor });
  const missed = await read({ job_id, after: Number.MAX_SAFE_INTEGER });
  check(!quiet.events.length && quiet.brief_state.mode === "unchanged" && missed.resync_required &&
    missed.brief_state.mode === "full" && missed.brief_state.job.job_id === job_id &&
    !("events" in missed.brief_state) && !("cursor" in missed.brief_state),
    "resynchronization restores the same job with a separate event envelope");
  await switchSession("geminiovo-telemetry-recorder");
  const observer = await read({ job_id, after: quiet.cursor, wait_mode: "attention", compact: true, want_delta: true });
  const retry = await read({ job_id, after: message.cursor, ack_snapshot: observer.brief_state.snapshot_id });
  check(retry.brief_state?.mode === "unchanged" && retry.events.some(e => e.type === "plan_stopped"),
    "an observer can acknowledge its own snapshot while explicitly replaying an earlier event range");
}

export async function verifySnapshotRetention({ post, tool, close, read, call, check }) {
  const first = { scope: "decision", want_delta: true };
  const held = await read("observe", first);
  const repeat = { scope: first.scope, base_id: held.snapshot_id };
  check((await call("observe", repeat)).mode === "full", "an active observer and writer cannot share a snapshot");
  // Fill more than the global limit across transient readers, then repeat without closing them.
  for (let i = 0; i < 8; i++) {
    const init = await post(null, "initialize", { read_only: true });
    const id = init.headers.get("mcp-session-id");
    assert.ok(id);
    try {
      for (let n = 0; n < 8; n++) {
        const response = await tool(id, "observe", first);
        assert.ok((await response.json()).result?.structuredContent?.snapshot_id);
      }
    } finally {
      assert.equal((await close(id)).status, 204);
    }
  }
  check((await read("observe", repeat)).mode === "unchanged",
    "released readers leave no retained snapshots consuming the live session budget");
  for (let i = 0; i < 64; i++) await read("observe", first);
  const evicted = await read("observe", repeat);
  check(evicted.mode === "full" && evicted.full_reason === "missing_base",
    "continued reads evict old snapshots and restore a complete decision on the next read");
  const large = { ...first, job_id: "x".repeat(512 * 1024) };
  const missing = await read("observe", large);
  check((await read("observe", { ...large, base_id: missing.snapshot_id })).mode === "full",
    "a large selection cannot bypass the byte budget through a small stale-job response");
}

// Apply the public wire format at the client, keeping only facts and the snapshot ID.
function restore(base, response) {
  const { mode, snapshot_id, full_reason, observed_at_tick, ...fields } = response;
  if (mode === "full") return structuredClone(fields);
  assert.equal(fields.base_id, base.snapshot_id);
  const result = restore(null, base);
  function apply(target, { patch, unset }) {
    for (const key of unset ?? []) delete target[key];
    Object.assign(target, patch);
  }
  apply(result, fields);
  for (const [name, section] of Object.entries(fields.deltas ?? {})) apply(result[name], section);
  return result;
}

export async function verifySnapshots({ call, check, command, verifyWorld, expected, item, initial, poll, resume }) {
  command("clear @a " + item);
  await verifyWorld(expected, 0, "the held stack is gone and watched main inventory really is empty");
  const lost = (await resume()).brief_state;
  const replayed = (await resume()).brief_state;
  const reference = (await call("get_events", { ...poll, base_id: undefined, want_delta: true })).brief_state;
  for (const update of [lost, replayed]) {
    assert.equal(update.mode, "delta");
    assert.equal(update.patch.inventory_counts[item], 0);
    assert.ok(update.unset.includes("main_hand"));
    assert.deepEqual(restore(initial, update), restore(null, reference));
  }
  check(!("main_hand" in reference) && reference.inventory_counts[item] === 0,
    "loss replays the same changes and restores the explicit read, including removal versus zero");
  const current = await resume({ ack_snapshot: replayed.snapshot_id });
  await resume({ ack_snapshot: initial.snapshot_id });
  const following = await resume();
  check(current.brief_state.mode === "unchanged" && following.brief_state.mode === "unchanged" &&
    following.brief_state.base_id === replayed.snapshot_id, "an out-of-order acknowledgment cannot rewind the retained facts");
  const reset = (await resume({ compact: true, want_delta: true })).brief_state;
  const delayed = await resume({ ack_snapshot: replayed.snapshot_id });
  const again = await resume();
  const renewed = await resume({ ack_snapshot: reset.snapshot_id });
  check([reset, delayed.brief_state, again.brief_state].every(state => state.mode === "full" &&
    state.job.job_id === initial.job.job_id && state.inventory_counts[item] === 0) &&
    renewed.brief_state.mode === "unchanged" && renewed.brief_state.base_id === reset.snapshot_id,
    "explicit recovery abandons a lost client snapshot until the new full read is retained");
  await resume({ ack_cursor: renewed.cursor });
  const missing = (await resume({ job_id: "expired" })).brief_state;
  check(missing.mode === "full" && missing.job_state === "stale" && !missing.job && !missing.inventory_counts,
    "an unknown job replaces the prior state without borrowing its receipt or watched inventory");
  command("give @a " + item + " 2");
  await verifyWorld(expected, 2, "restored the same main inventory for subsequent observations");
}
