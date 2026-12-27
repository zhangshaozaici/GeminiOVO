import assert from "node:assert/strict";

const pos = { x: 0, y: -60, z: 2 };
const book = 'lectern[has_book=true]{Book:{id:"minecraft:writable_book",Count:1b,tag:{pages:["a","b","c"]}},Page:1}';

export async function verifyControls({ call, probe, check, consoleCmd }) {
  const act = async (request_id, step) => {
    const job = await call("plan_submit", { request_id, wait_s: 6, steps: [{ id: "act", ...step }] });
    return call("plan_query", { job_id: job.job_id });
  };
  const observe = base_id => call("observe", { scope: "menu", want_delta: true, base_id });
  consoleCmd("tp @a 0.5 -60 0.5");
  consoleCmd("clear @a");
  consoleCmd("setblock 0 -60 2 minecraft:" + book);
  const open = async id => {
    const result = await act(id, { type: "open_container", pos });
    assert.equal(result.status, "completed", result.detail);
    return probe("listen");
  };
  assert.deepEqual(await open("book"), { page: 2, bookPage: 2, cursor: 0, changes: 0 });
  const initial = await observe();
  assert.deepEqual(initial.menu.open_pos, pos);
  assert.equal(initial.menu.controls?.page, 2);
  assert.equal(initial.menu.controls.page_count, 3);
  assert.equal(initial.menu.data_slots[0], 1);
  assert.deepEqual(initial.menu.controls.operations, ["set_page"]);
  assert.ok(initial.menu.controls.control_view_id);
  check(true, "first read sees page two without a listener update");

  const turn = (view, page) => ({ type: "menu_button", control: "set_page", page,
    expected_menu_gen: view.menu_generation, control_view_id: view.controls.control_view_id });
  const press = turn(initial.menu, 3);
  const moved = await act("turn", press);
  assert.equal(moved.status, "completed", moved.detail);
  const changed = { page: 3, bookPage: 3, cursor: 0, changes: 1 };
  assert.deepEqual(await probe(), changed);
  const [op] = moved.receipt.operations;
  assert.equal(op.kind, "menu_button");
  assert.equal(op.effects, "confirmed");
  assert.match(op.detail, /page=3/);
  const brief = await call("plan_query", { job_id: moved.job_id, detail: "brief" });
  assert.match(brief.menu_control, /page=3/);
  const next = await observe(initial.snapshot_id);
  assert.equal(next.mode, "delta");
  assert.equal(next.deltas.menu.patch.controls.page, 3);
  assert.equal(next.deltas.menu.patch.data_slots[0], 2);
  check(true, "one verified page change survives compact receipts and menu deltas");

  const view = () => observe().then(v => v.menu);
  const rejected = async (id, step, expected) => {
    const result = await act(id, step);
    assert.ok(["failed", "paused", "blocked"].includes(result.status), result.detail);
    assert.deepEqual(result.receipt.operations, []);
    assert.deepEqual(await probe(), expected);
    return result;
  };
  const page3 = await view();
  assert.notEqual(page3.controls.control_view_id, press.control_view_id);
  assert.deepEqual(await probe("overflow"), { ...changed, accepted: true });
  const already = await act("already", turn(page3, 3));
  assert.equal(already.status, "completed");
  assert.deepEqual(already.receipt.operations, []);
  assert.equal((await act("turn", press)).job_id, moved.job_id);
  assert.deepEqual(await probe(), changed);
  await rejected("stale", turn(initial.menu, 1), changed);
  await rejected("beyond", turn(page3, 4), changed);
  check(true, "out of range, old views, same page and replay do not issue a second click");

  const fresh = await open("reopen");
  const current = await view();
  assert.notEqual(current.menu_generation, page3.menu_generation);
  await rejected("old-generation", turn(page3, 1), fresh);
  const pending = await call("plan_submit", { request_id: "cancel", steps: [
    { id: "hold", type: "wait", ticks: 300 }, { id: "later", ...turn(current, 1) }
  ] });
  await call("stop");
  assert.equal((await call("plan_query", { job_id: pending.job_id })).status, "stopped");
  assert.deepEqual(await probe(), fresh);
  check(true, "a new generation and stop cancel pending turns without altering the book");

  await open("before-revoke");
  const permitted = await view();
  await call("protection", { action: "set_private_chest", pos });
  const hidden = await view();
  assert.deepEqual(hidden.controls, { state: "unreadable" });
  assert.deepEqual(hidden.data_slots, {});
  const denied = await act("private", turn(permitted, 1));
  assert.notEqual(denied.status, "completed");
  assert.deepEqual(denied.receipt.operations, []);
  assert.equal((await probe()).bookPage, 3);
  await call("protection", { action: "remove_private_chest", pos });
  await call("stop");
  check(true, "revocation hides page controls and prevents the old turn");

  await open("before-rewind");
  const held = await view();
  await probe("rewind");
  const noEffect = await act("rewind", turn(held, 1));
  assert.notEqual(noEffect.status, "completed");
  assert.deepEqual(noEffect.receipt.operations.map(o => o.effects), ["none"]);
  assert.match(noEffect.receipt.operations[0].detail, /unchanged.*accepted=true/);
  assert.deepEqual(await probe(), { page: 3, bookPage: 3, cursor: 0, changes: 2 });
  check(true, "a native acknowledgement without the requested final page does not succeed");

  await open("before-swap");
  const victim = await view();
  await probe("replace");
  const unknown = await act("replace", turn(victim, 2));
  assert.notEqual(unknown.status, "completed");
  assert.deepEqual(unknown.receipt.operations.map(o => o.effects), ["unknown"]);
  const uncertain = await call("plan_query", { job_id: unknown.job_id, detail: "brief" });
  assert.equal(uncertain.blocking_ops[0].kind, "menu_button");
  assert.equal(uncertain.next_action, "inspect_menu");
  assert.deepEqual(await probe(), { bookPage: 2, cursor: 0, changes: 1 });
  check(true, "replacement during the native call preserves an unknown effect in the brief receipt");
  await call("stop");

  for (const block of ["stonecutter", "loom", "chest"]) {
    await probe("close");
    assert.equal((await view()).controls.state, "unavailable");
    consoleCmd("setblock 0 -60 2 minecraft:" + block);
    const actual = await open(block);
    const base = await observe();
    if (block === "chest") assert.equal(base.menu.controls.state, "unsupported");
    else {
      assert.equal(actual.rows, 0);
      assert.equal(base.menu.data_slots[0], actual.selected);
      assert.equal(base.menu.controls.selected_index, -1, block + " has no rows to select");
      const selected = await probe("select");
      assert.ok(selected.rows >= 2);
      assert.equal(selected.selected, 1);
      const delta = await observe(base.snapshot_id);
      assert.equal(delta.mode, "delta");
      assert.equal(delta.deltas.menu.patch.controls.selected_index, selected.selected);
      assert.equal(delta.deltas.menu.patch.data_slots[0], selected.selected);
      assert.equal(selected.cursor, 0);
    }
    assert.equal(actual.cursor, 0);
  }
  check(true, "selection getters preserve no-selection and distinguish unsupported and closed menus");
}
