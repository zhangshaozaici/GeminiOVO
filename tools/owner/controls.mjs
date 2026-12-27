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
      const beforeQuery = await probe("first");
      assert.equal(beforeQuery.selected, 0);
      const read = fields => call("observe", { scope: "menu_list", compact: true, ...fields });
      const choose = page => ({ type: "menu_click", control: "select_row", row_id: page.rows[0].row_id,
        page: page.page, expected_menu_gen: page.menu_generation, control_view_id: page.control_view_id });
      const full = await read({ limit: 64 });
      assert.equal(full.menu_list.rows.length, beforeQuery.rows);
      assert.equal(full.menu_list.truncated, false);
      const first = await read({ limit: 1, want_delta: true });
      assert.equal(first.menu_list.truncated, true);
      assert.equal(first.menu_list.next_offset, 1);
      const second = await read({ limit: 1, offset: first.menu_list.next_offset,
        list_version: first.menu_list.list_version, base_id: first.snapshot_id });
      assert.equal(second.mode, "full");
      assert.equal(second.menu_list.page, 2);
      assert.deepEqual(second.menu_list.rows, [full.menu_list.rows[1]]);
      assert.notEqual(second.menu_list.control_view_id, first.menu_list.control_view_id);
      await rejected(block + "-old-page", choose(first.menu_list), beforeQuery);
      await rejected(block + "-outside", { ...choose(second.menu_list), row_id: beforeQuery.row }, beforeQuery);
      const end = await read({ offset: beforeQuery.rows, limit: 1 });
      assert.deepEqual(end.menu_list.rows, []);
      assert.equal(end.menu_list.total, beforeQuery.rows);
      assert.equal(end.menu_list.truncated, false);
      assert.ok(!end.menu_list.next_offset && !end.menu_list.control_view_id);
      const none = await read({ query: "no-such-row", limit: 1, base_id: first.snapshot_id });
      assert.equal(none.mode, "full");
      assert.equal(none.menu_list.total, 0);
      assert.deepEqual(none.menu_list.rows, []);
      assert.equal(none.menu_list.truncated, false);
      if (block === "loom") {
        const named = (await read({ query: "Red Chief" })).menu_list;
        assert.equal(named.total, 4);
        assert.deepEqual(Object.fromEntries(named.rows.map(r => [r.row_id, r.name])), {
          "minecraft:square_top_left": "Red Chief Dexter Canton",
          "minecraft:square_top_right": "Red Chief Sinister Canton",
          "minecraft:stripe_top": "Red Chief",
          "minecraft:triangles_top": "Red Chief Indented"
        });
      }
      const query = block === "stonecutter" ? { item_filter: "minecraft:stone_slab" } : { query: "Stripe Top" };
      const filtered = await read(query);
      const { menu_list: list } = filtered;
      const bytes = body => Buffer.byteLength(JSON.stringify(body));
      check(bytes(filtered) < bytes(full), block + " list response bytes at the same selection", {
        full: { calls: 1, bytes: bytes(full), rows: full.menu_list.rows.length },
        filtered: { calls: 1, bytes: bytes(filtered), rows: list.rows.length }
      });
      assert.equal(list?.state, "ready", "filtered candidates available without a slot dump");
      assert.equal(list.source, "menu");
      assert.equal(list.kind, block === "stonecutter" ? "recipes" : "patterns");
      assert.equal(list.truncated, false);
      assert.equal(list.rows.length, 1);
      assert.ok(list.list_version && list.rows[0].row_id);
      if (block === "stonecutter") assert.equal(list.rows[0].item_id, "minecraft:stone_slab");
      else assert.equal(list.rows[0].row_id, "minecraft:stripe_top");
      assert.deepEqual(await probe(), beforeQuery);
      assert.ok(list.control_view_id, "only an observed filtered page grants selection");
      const picked = await act(block + "-pick", choose(list));
      assert.equal(picked.status, "completed", picked.detail);
      assert.deepEqual(picked.receipt.operations.map(o => o.effects), ["confirmed"]);
      const after = await probe();
      assert.ok(after.selected > 0);
      assert.equal(after.row, list.rows[0].row_id);
      assert.equal(after.bag, beforeQuery.bag);
      assert.equal(after.cursor, 0);
      if (block === "stonecutter") assert.equal(after.slabs, 2);
      else {
        assert.equal(after.banner, true);
        assert.equal(after.pattern, "ts");
      }
      check(true, block + ": filtered first result selects the original nonzero row and previews without taking");
      const again = (await read(query)).menu_list;
      assert.equal(again.selected_row_id, after.row);
      const same = await act(block + "-same", choose(again));
      assert.equal(same.status, "completed");
      assert.deepEqual(same.receipt.operations, []);
      assert.deepEqual(await probe(), after);

      const previous = await read({ limit: 1, want_delta: true });
      const changed = await probe(block === "stonecutter" ? "reorder" : "material");
      if (block === "stonecutter") assert.notEqual(previous.menu_list.rows[0].row_id, changed.first);
      await rejected(block + "-stale-index", choose(previous.menu_list), changed);
      const stale = (await read({ limit: 1, offset: 1, list_version: previous.menu_list.list_version })).menu_list;
      assert.equal(stale.state, "stale");
      assert.ok(!stale.rows && !stale.control_view_id);
      const updated = await read({ limit: 1, base_id: previous.snapshot_id });
      assert.equal(updated.mode, "full");
      assert.equal(updated.menu_list.menu_generation, previous.menu_list.menu_generation);
      assert.notEqual(updated.menu_list.list_version, previous.menu_list.list_version);
      const freshPick = await act(block + "-fresh", choose(updated.menu_list));
      assert.equal(freshPick.status, "completed", freshPick.detail);
      assert.equal((await probe()).row, updated.menu_list.rows[0].row_id);
      if (block === "stonecutter") {
        const duplicated = await probe("duplicate");
        const duplicate = (await read({ limit: 1 })).menu_list;
        assert.deepEqual(duplicate.ambiguous_row_ids, [duplicated.first]);
        assert.deepEqual(duplicate.operations, []);
        const old = (await read({ limit: 2 })).menu_list;
        await rejected(block + "-ambiguous", choose(old), duplicated);
        const replaced = await probe("material");
        await rejected(block + "-changed-input", { ...choose(old), row_id: old.rows[1].row_id }, replaced);
      }
      check(true, block + ": page boundaries, old views, changed inputs and already-selected rows are safe");

      const shown = (await read({ limit: 2 })).menu_list;
      if (block === "stonecutter") {
        const closed = await probe("close");
        const unavailable = (await read()).menu_list;
        assert.equal(unavailable.state, "unavailable");
        assert.ok(!unavailable.rows);
        await rejected(block + "-closed", choose(shown), closed);
      } else {
        await call("protection", { action: "set_private_chest", pos });
        assert.deepEqual((await read()).menu_list, { state: "unreadable", source: "menu" });
        const denied = await act(block + "-denied", choose(shown));
        assert.notEqual(denied.status, "completed");
        assert.deepEqual(denied.receipt.operations, []);
        await call("protection", { action: "remove_private_chest", pos });
        await call("stop");
      }
    }
    assert.equal(actual.cursor, 0);
  }
  check(true, "selection getters preserve no-selection and distinguish unsupported and closed menus");
}
