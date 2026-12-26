import assert from "node:assert/strict";

const item_id = "minecraft:coal";
const collect = { id: "pick", type: "collect_drops", item_id, count: 3, max_wait_ticks: 20 };

export async function verifySupply({ call, check, consoleCmd, probe, sleep, switchSession }) {
  const read = job_id => call("plan_query", { job_id });
  const facts = job_id => call("observe", { scope: "decision", job_id, watch_items: [item_id], compact: true });
  const act = async (request_id, ...steps) => read((await call("plan_submit", { request_id, steps, wait_s: 8 })).job_id);
  consoleCmd("tp @a 0.5 -60 0.5");
  consoleCmd("clear @a");
  assert.equal((await probe()).bag, 0);
  const empty = await act("empty", collect, { id: "tail", type: "say", text: "collected" });
  assert.equal(empty.pause_reason, "insufficient_stock", empty.detail);
  assert.equal(empty.completed_steps, 0);
  assert.equal((await probe()).bag, 0);
  const decision = await facts(empty.job_id);
  assert.equal(decision.inventory_counts[item_id], 0);
  assert.equal(decision.job.supply.remaining, 3);
  check(true, "no items appeared, the counted pickup stops before the next action");

  for (const [name, material, extra] of [
    ["loose", { item_id }, "coal"], ["tagged", { item_tag: "minecraft:coals" }, "charcoal"]
  ]) {
    consoleCmd("item replace entity @a hotbar.1 with minecraft:coal");
    consoleCmd("item replace entity @a hotbar.2 with minecraft:" + extra);
    const drop = await act("drop-" + name, { id: "drop", type: "drop_item", ...material, count: 5, allow_partial: true });
    assert.equal(drop.status, "completed", drop.detail);
    const brief = await call("plan_query", { job_id: drop.job_id, detail: "brief", compact: true });
    assert.equal(brief.deficit_count, 3);
    assert.equal(brief.next_action, "inspect_receipt");
    assert.equal(drop.receipt.operations.length, 1);
    assert.equal(drop.receipt.operations[0].requested_count, 5);
    assert.equal(drop.receipt.deficit_count, 3);
    assert.equal(drop.receipt.dropped_count, 2);
    assert.equal((await probe()).bag, 0);
    consoleCmd("kill @e[type=item]");
    check(true, name + " partial drop reports one order, two thrown and three missing");
  }

  const pos = { x: 0, y: -60, z: 2 };
  consoleCmd("setblock 0 -60 2 chest[facing=north,type=left]");
  consoleCmd("setblock 1 -60 2 chest[facing=north,type=right]");
  consoleCmd("item replace block 0 -60 2 container.0 with minecraft:coal 3");
  const open = await act("joined-menu", { id: "view", type: "open_container", pos });
  const window = (await call("observe", { scope: "menu" })).menu;
  assert.equal(window.slots.length, 90);
  const expected_menu_gen = window.menu_generation;
  const implicit = await act("implicit-move", { id: "move", type: "transfer_item", direction: "take",
    count: 1, item_id, expected_menu_gen });
  assert.equal(implicit.supply.confirmed, 1);
  const clicked = await act("implicit-click", { id: "pick", type: "menu_click", click_type: "QUICK_MOVE",
    slot_index: window.slots.find(s => s.item?.item_id === item_id).index, expected_menu_gen });
  assert.equal(clicked.status, "completed", clicked.detail);
  assert.equal((await probe()).bag, 3);
  await act("leave-window", { id: "close", type: "close_container" });
  const prior = await call("observe", { scope: "decision", job_id: implicit.job_id, want_delta: true });
  assert.equal(prior.job.supply.confirmed, 1);
  for (const x of [1, 0]) {
    await call("protection", { action: "set_private_chest", pos: { ...pos, x } });
    for (const { job_id } of [open, implicit, clicked]) {
      const decision = await call("observe", { scope: "decision", job_id, base_id: prior.snapshot_id });
      assert.equal(decision.job_state, "unreadable");
      const wait = await call("get_events", { after: 0, job_id, wait_mode: "attention", wait_s: 0,
        brief_state: true, compact: true });
      for (const view of [await read(job_id), await call("plan_query", { job_id, detail: "brief" }), wait.brief_state.job]) {
        assert.ok(view.unreadable && !view.detail && !view.supply && !view.step_id && !view.recent_op);
        assert.ok(!view.receipt?.operations.some(o => o.detail || o.item_id || o.step_id));
      }
      assert.ok(!wait.events.some(e => e.job_id === job_id && e.detail));
    }
    await call("protection", { action: "remove_private_chest", pos: { ...pos, x } });
    assert.equal((await read(implicit.job_id)).supply.confirmed, 1);
  }
  check(true, "restricting either chest half hides the open and implicit transfer and click even after closing");
  consoleCmd("clear @a");
  consoleCmd("fill 0 -60 2 1 -60 2 air");

  const take = { id: "move", type: "transfer_item", pos, item_id, direction: "take", count: 80 };
  function chest(slots) {
    consoleCmd("setblock 0 -60 2 minecraft:chest");
    consoleCmd("data modify block 0 -60 2 Items set value [" + slots.map((count, i) =>
      '{Slot:' + i + 'b,id:"minecraft:coal",Count:' + count + 'b}').join(",") + "]");
  }
  chest([48, 48]);
  for (let i = 0; i < 35; i++) consoleCmd("item replace entity @a " +
    (i < 9 ? "hotbar." + i : "inventory." + (i - 9)) + " with minecraft:dirt 64");
  const before = { bag: 0, chest: 96, cursor: 0 };
  assert.deepEqual(await probe(), before);
  assert.equal((await call("observe", { scope: "inventory" })).inventory.length, 35);
  const strict = await act("strict", { ...take, allow_partial: false });
  assert.deepEqual(await probe(), before);
  assert.equal(strict.supply.state, "capacity_short");
  assert.equal(strict.supply.remaining, 80);
  assert.notEqual(strict.status, "completed");
  check(true, "strict transfer into one slot declines before the first click");

  consoleCmd("clear @a");
  chest(Array(24).fill(8));
  assert.deepEqual(await probe(), { bag: 0, chest: 192, cursor: 0 });
  const many = { request_id: "many", steps: [{ ...take, count: 133 }] };
  const begin = await call("plan_submit", many);
  let middle;
  for (let i = 0; i < 60; i++) {
    middle = await probe();
    if (middle.bag > 0) break;
  }
  assert.ok(middle.bag > 0 && middle.bag < 133, "no safe boundary before " + middle.bag);
  assert.equal(middle.bag + middle.chest, 192);
  assert.equal(middle.cursor, 0);
  await call("plan_submit", { request_id: "urgent", priority: "preempt",
    steps: [{ id: "hold", type: "wait", ticks: 15 }] });
  await sleep(200);
  const suspended = await read(begin.job_id);
  const kept = await probe();
  assert.equal(suspended.status, "queued");
  assert.equal(kept.bag, suspended.supply.confirmed);
  assert.equal(kept.bag + kept.chest, 192);
  assert.equal(kept.cursor, 0);
  await switchSession("new-controller");
  const resumed = await call("plan_query", { request_id: many.request_id });
  assert.equal(resumed.job_id, begin.job_id);
  assert.equal((await call("plan_submit", { ...many, wait_s: 7 })).job_id, begin.job_id);
  const done = await read(begin.job_id);
  assert.equal(done.status, "completed", done.detail);
  assert.equal(done.supply.remaining, 0);
  assert.equal(done.receipt.taken_count, 133);
  assert.equal(done.receipt.deficit_count, 0);
  assert.deepEqual(await probe(), { bag: 133, chest: 59, cursor: 0 });
  check(true, "one task resumes after preemption and controller handoff without repeating a single stack");

  consoleCmd("clear @a");
  chest([48, 48]);
  for (let i = 0; i < 35; i++) consoleCmd("item replace entity @a " +
    (i < 9 ? "hotbar." + i : "inventory." + (i - 9)) + " with minecraft:dirt 64");
  assert.deepEqual(await probe(), before);
  const partial = { ...take, allow_partial: true };
  const part = await act("partial", partial);
  const after = { bag: 64, chest: 32, cursor: 0 };
  assert.deepEqual(await probe(), after);
  assert.equal(part.status, "completed", part.detail);
  assert.equal(part.supply.state, "capacity_short");
  assert.equal(part.supply.remaining, 16);
  assert.equal(part.receipt.taken_count, 64);
  assert.equal(part.receipt.deficit_count, 16);
  assert.deepEqual((await facts(part.job_id)).job.supply, part.supply);
  const latest = await call("observe", { scope: "decision", job_id: part.job_id });
  assert.equal(latest.inventory_counts?.[item_id], 64, "the next decision sees the material without a separate watch");
  check(true, "allowed partial transfer into one slot records all 64 and the missing 16", after);
  consoleCmd("clear @a minecraft:coal");
  chest([48, 48]);
  assert.deepEqual(await probe(), before);
  const returned = await act("return", partial, { ...take, id: "return", direction: "put", from_step_ref: "move.count" });
  assert.equal(returned.status, "completed", returned.detail);
  assert.equal(returned.receipt.put_count, 64);
  assert.deepEqual(await probe(), before);
  check(true, "the following action can reference the entire confirmed count across source stacks");

  consoleCmd("clear @a");
  consoleCmd("give @a minecraft:coal 7");
  chest([]);
  assert.deepEqual(await probe(), { bag: 7, chest: 0, cursor: 0 });
  const limited = await act("partial-put", { ...partial, direction: "put", count: 12 });
  assert.equal(limited.status, "completed", limited.detail);
  assert.deepEqual(await probe(), { bag: 0, chest: 7, cursor: 0 });
  assert.equal(limited.supply.target, 12);
  assert.equal(limited.supply.confirmed, 7);
  assert.equal(limited.supply.remaining, 5);
  assert.equal(limited.supply.state, "source_short");
  assert.equal(limited.receipt.deficit_count, 5);
  check(true, "put keeps the original quantity when only part of the source is available");

  const short = await act("short", { ...take, allow_partial: false });
  assert.equal(short.supply.state, "source_short");
  assert.equal(short.supply.confirmed, 0);
  assert.equal(short.supply.remaining, 80);
  assert.deepEqual(await probe(), { bag: 0, chest: 7, cursor: 0 });
  check(true, "strict source shortage leaves both inventories unchanged");

  chest(Array(24).fill(8));
  const stopInput = { ...many, request_id: "halt" };
  const active = await call("plan_submit", stopInput);
  let moving;
  for (let i = 0; i < 60; i++) {
    moving = await probe();
    if (moving.bag > 0) break;
  }
  assert.ok(moving.bag > 0 && moving.bag < 133);
  await call("stop");
  const stopped = await read(active.job_id);
  const saved = await probe();
  assert.equal(stopped.status, "stopped");
  assert.equal(saved.bag, stopped.receipt.taken_count);
  assert.equal(saved.bag, stopped.supply.confirmed);
  assert.equal(saved.bag + saved.chest, 192);
  assert.equal(saved.cursor, 0);
  assert.equal(stopped.supply.remaining, 133 - saved.bag);
  assert.equal((await call("plan_submit", stopInput)).job_id, active.job_id);
  assert.equal((await act("fresh", { id: "close", type: "close_container" })).status, "completed");
  assert.deepEqual(await probe(), saved);
  check(true, "stop keeps settled stacks and a fresh request does not revive the remainder", saved);
  consoleCmd("setblock 12 -60 2 minecraft:chest");
  const far = await act("far", { ...take, pos: { ...pos, x: 12 } });
  assert.equal(far.pause_reason, "path_blocked");
  assert.deepEqual(await probe(), saved);
  assert.equal(far.supply.state, "unreachable");
  assert.equal(far.supply.remaining, 80);
  check(true, "unreachable is distinct from shortage and cannot move stock");

  consoleCmd("clear @a");
  chest([8, 8]);
  assert.equal((await act("start", { id: "open", type: "open_container", pos })).status, "completed");
  const generation = (await call("observe", { scope: "menu" })).menu.menu_generation;
  assert.deepEqual(await probe("replace"), { bag: 0, chest: 16, cursor: 0 });
  const replaced = { ...take, expected_menu_gen: generation, confirm_ambiguous: true, count: 12 };
  const unknown = await act("interrupted-click", replaced);
  assert.equal(unknown.supply.state, "unconfirmed", unknown.detail);
  assert.equal(unknown.supply.confirmed, 0);
  assert.equal(unknown.receipt.taken_count, 0);
  assert.equal(unknown.receipt.effects, "unknown");
  const uncertain = await facts(unknown.job_id);
  assert.equal(uncertain.job.supply.remaining, 12);
  assert.equal(uncertain.job.blocking_ops[0].kind, "take");
  assert.equal(uncertain.inventory_counts[item_id], 8);
  assert.equal((await act("interrupted-click", replaced)).job_id, unknown.job_id);
  assert.deepEqual(await probe(), { bag: 8, chest: 8, cursor: 0 });
  check(true, "a window closed during a native click leaves unknown attribution and a visible inventory, without retry");

  consoleCmd("clear @a");
  consoleCmd("kill @e[type=item]");
  const sweep = { id: "sweep", type: "collect_drops", item_id };
  const ordinary = await act("sweep", sweep);
  assert.equal(ordinary.status, "completed");
  assert.ok(!ordinary.supply);
  const spawn = (x, n) => consoleCmd("summon minecraft:item " + x +
    ' -59.8 0.9 {Item:{id:"minecraft:coal",Count:' + n + 'b},PickupDelay:0s}');
  spawn(4.95, 2);
  const immediate = await act("immediate", { ...collect, count: 2, max_wait_ticks: 100 });
  assert.equal(immediate.status, "completed", immediate.detail);
  assert.equal(immediate.supply.confirmed, 2);
  assert.equal(immediate.receipt.taken_count, 0);
  assert.equal((await probe()).bag, 2);
  check(true, "ordinary sweep is best effort and an off-centre pickup is verified against main inventory");

  consoleCmd("tp @a 0.5 -60 0.5");
  consoleCmd("setblock 1 -60 0 minecraft:dirt");
  const delayed = { request_id: "delayed", steps: [
    { id: "clear", type: "break_block", pos: { x: 1, y: -60, z: 0 } },
    { ...collect, max_wait_ticks: 120 }
  ], budget: { break_budget: 1, place_budget: 0 } };
  const digging = await call("plan_submit", delayed);
  let waiting;
  for (let i = 0; i < 60; i++) {
    waiting = await read(digging.job_id);
    if (waiting.supply?.state === "waiting") break;
    await sleep(50);
  }
  assert.equal(waiting.supply?.remaining, 1, waiting.detail);
  consoleCmd("setblock 1 -60 0 minecraft:bricks");
  spawn(3.92, 1);
  const filled = await read((await call("plan_submit", { ...delayed, wait_s: 8 })).job_id);
  assert.equal(filled.job_id, digging.job_id);
  assert.equal(filled.status, "completed", filled.detail);
  assert.equal(filled.supply.confirmed, 3);
  assert.equal(filled.receipt.operations.filter(o => o.kind === "break_block").length, 1);
  assert.equal((await probe()).bag, 3);
  check(true, "the original job waits for its missing item after a break without rebreaking the replacement");

  consoleCmd("tp @a 0.5 -60 0.5");
  consoleCmd("setblock 1 -60 0 air");
  consoleCmd("clear @a");
  consoleCmd("kill @e[type=item]");
  await probe("join");
  spawn(5.8, 3);
  assert.equal((await probe("check")).ground, 3);
  const gone = await call("plan_submit", { request_id: "gone", steps: [collect] });
  assert.equal((await probe("steal")).other, 3);
  const stolen = await act("gone", collect);
  assert.equal(stolen.job_id, gone.job_id);
  assert.equal(stolen.supply.remaining, 3);
  assert.equal(stolen.pause_reason, "insufficient_stock");
  assert.equal((await probe()).bag, 0);
  check(true, "a competing pickup does not satisfy the companion inventory condition");

  consoleCmd("tp @a[name=!TestHost,name=!Visitor] 0.5 -60 0.5");
  consoleCmd("give @a[name=!TestHost,name=!Visitor] minecraft:coal 8");
  assert.equal((await probe("check")).owner, 2304);
  const offer = { id: "offer", type: "deliver_to_owner", item_id, count: 3, max_wait_ticks: 15 };
  const first = await act("first", offer);
  assert.equal(first.delivery.received, 0, first.detail);
  assert.equal(first.delivery.remaining, 3);
  assert.equal((await probe("check")).ground, 3);
  assert.equal((await probe("steal")).other, 6);
  assert.equal((await act("first", offer)).job_id, first.job_id);
  assert.equal((await probe()).bag, 5);
  const late = await act("second", offer);
  assert.equal(late.delivery.received, 0, late.detail);
  assert.equal((await probe("check")).ground, 3);
  const received = await probe("receive");
  assert.equal(received.owner, 2243);
  assert.equal(received.bag, 2);
  const evidence = await facts(late.job_id);
  assert.equal(evidence.job.delivery.received, 3);
  assert.equal(evidence.job.delivery.remaining, 0);
  assert.ok(evidence.job.receipt_version > late.receipt_version);
  assert.equal((await facts(first.job_id)).job.delivery.received, 0);
  assert.equal((await act("second", offer)).job_id, late.job_id);
  assert.equal((await probe("check")).ground, 0);
  assert.equal((await probe()).bag, 2);
  check(true, "only owner pickup of the original entity updates that delivery, even after the wait has expired");
}
