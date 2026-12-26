import assert from "node:assert/strict";

const pos = { x: 0, y: -60, z: 2 };
const stock = [["minecraft:coal", 3], ["minecraft:raw_iron", 2]];
const fire = { id: "fire", type: "smelt", pos, recipe_id: "minecraft:iron_ingot_from_smelting_raw_iron",
  fuel_item_id: "minecraft:coal", count: 1 };

async function verifyWindowChanges({ call, probe, check }, before) {
  const menu = async () => (await call("observe", { scope: "menu" })).menu;
  const act = async (request_id, step) => {
    const job = await call("plan_submit", { request_id, wait_s: 5, steps: [{ id: "act", ...step }] });
    return call("plan_query", { job_id: job.job_id });
  };
  const open = async id => {
    assert.equal((await act(id, { type: "open_container", pos })).status, "completed");
    const found = await menu();
    assert.deepEqual(found.open_pos, pos);
    return found;
  };
  const pickup = view => ({ type: "menu_click", click_type: "PICKUP", expected_menu_gen: view.menu_generation,
    slot_index: view.slots.find(s => s.owner_kind === "player" && s.item?.item_id === "minecraft:raw_iron").index });
  const normal = await open("cursor");
  assert.equal((await act("pick", pickup(normal))).status, "completed");
  const carrying = await probe();
  assert.deepEqual(carrying, { ...before, raw: 0, cursor: 2 });
  const refused = await act("full-cursor", { type: "transfer_item", pos, direction: "put",
    item_id: "minecraft:coal", count: 1, expected_menu_gen: normal.menu_generation });
  assert.match(refused.detail, /cursor/i);
  assert.deepEqual(await probe(), carrying);
  assert.equal((await act("return", pickup(normal))).status, "completed");
  assert.deepEqual(await probe(), before);
  check(true, "structured transfers preserve a held stack for deliberate cursor clicks");
  for (const change of ["reopen", "replace", "close", "revoke"]) {
    const view = await open("start-" + change);
    if (change === "reopen") {
      assert.notEqual((await open("again")).menu_generation, view.menu_generation);
    } else {
      if (change === "revoke") await call("protection", { action: "set_private_chest", pos });
      else await probe(change);
      const hidden = await menu();
      assert.equal(hidden.slots.length, 0);
      if (change === "replace") assert.equal(hidden.container_id, view.container_id);
    }
    const result = await act("old-" + change, pickup(view));
    assert.ok(["failed", "paused", "blocked"].includes(result.status), result.detail);
    assert.deepEqual(await probe(), before);
    check(!result.receipt.operations.some(o => o.kind === "menu_click"), change + " blocks stale clicks");
    if (change === "revoke") await call("protection", { action: "remove_private_chest", pos });
    await call("stop");
  }
}

export async function verifySlots({ call, probe, check, consoleCmd, sleep }) {
  const menu = async () => (await call("observe", { scope: "menu" })).menu;
  consoleCmd("tp @a 0.5 -60 0.5");
  for (const block of ["minecraft:chest", "minecraft:furnace", "ironfurnaces:iron_furnace"]) {
    consoleCmd("clear @a");
    consoleCmd("item replace entity @a inventory.0 with minecraft:raw_iron 2");
    consoleCmd("item replace entity @a hotbar.8 with minecraft:coal 3");
    consoleCmd("setblock 0 -60 2 " + block);
    const before = await probe();
    assert.deepEqual(before, { raw: 2, coal: 3, ingots: 0, input: 0, fuel: 0, output: 0, cursor: 0 });
    const job = await call("plan_submit", { request_id: "open-" + block.split(":")[1],
      steps: [{ id: "open", type: "open_container", pos }, { id: "hold", type: "wait", ticks: 300 }] });
    let window;
    for (let i = 0; i < 80; i++) {
      window = await menu();
      if (window.menu_open && window.open_pos) break;
      await sleep(50);
    }
    assert.deepEqual(window.open_pos, pos);
    const bag = window.slots.filter(s => s.owner_kind === "player");
    assert.equal(bag.length, 36, block);
    assert.deepEqual(bag.filter(s => s.item).map(s => [s.item.item_id, s.item.count]).sort(), stock);
    check(window.slots.some(s => s.owner_kind === "container"), block + " identifies the same player inventory");
    if (block === "minecraft:chest") {
      await probe("mix");
      const mixed = (await menu()).slots.slice(0, 7);
      assert.deepEqual(mixed.map(s => s.owner_kind), ["container", "player", "unknown", "player",
        "unknown", "unknown", "unknown"]);
      check(mixed.every(s => s.item?.item_id === "minecraft:raw_iron"),
        "mixed equal stacks distinguish external wrappers, companion wrappers and unverifiable handlers");
    }
    await call("stop");
    assert.equal((await call("plan_query", { job_id: job.job_id })).status, "stopped");
    if (block === "minecraft:chest") {
      const click = await call("plan_submit", { request_id: "spoofed-click", wait_s: 4, steps: [
        { id: "take", type: "menu_click", slot_index: 4, expected_menu_gen: window.menu_generation, confirm_ambiguous: true }
      ] });
      const denied = await call("plan_query", { job_id: click.job_id });
      assert.equal(denied.pause_reason, "ambiguous_slot", denied.detail);
      assert.match(denied.detail, /ownership/i);
      assert.deepEqual(await probe(), before);
      check(true, "even an explicit generation cannot authorize an unverifiable slot");
      await call("stop");
      const move = await call("plan_submit", { request_id: "opaque-transfer", wait_s: 4, steps: [
        { id: "put", type: "transfer_item", direction: "put", item_id: "minecraft:coal", count: 1,
          pos, expected_menu_gen: window.menu_generation, confirm_ambiguous: true }
      ] });
      const blocked = await call("plan_query", { job_id: move.job_id });
      assert.equal(blocked.pause_reason, "ambiguous_slot", blocked.detail);
      assert.match(blocked.detail, /ownership/i);
      assert.deepEqual(await probe(), before);
      check(true, "transfer refuses to choose a destination in a menu with unverifiable slot ownership");
      await call("stop");
      await verifyWindowChanges({ call, probe, check }, before);
      continue;
    }
    for (const step of [
      { type: "transfer_item", pos, direction: "put", item_id: "minecraft:raw_iron", count: 1 },
      { type: "menu_click", slot_index: bag.find(s => s.item?.item_id === "minecraft:raw_iron").index, click_type: "QUICK_MOVE" }
    ]) {
      const attempt = await call("plan_submit", { request_id: step.type + "-" + block.split(":")[1], wait_s: 4,
        steps: [{ id: "ambiguous", ...step, expected_menu_gen: window.menu_generation }] });
      const refused = await call("plan_query", { job_id: attempt.job_id });
      assert.equal(refused.pause_reason, "ambiguous_slot", refused.detail);
      assert.deepEqual(await probe(), before);
      await call("stop");
    }
    check(true, block + " retains non-storage confirmation for automated and shift-click transfers");
    if (block === "minecraft:furnace") {
      consoleCmd("clear @a minecraft:raw_iron");
      const empty = await probe();
      assert.deepEqual(empty, { ...before, raw: 0 });
      const missing = await call("plan_submit", { request_id: "missing", wait_s: 3, steps: [
        { ...fire, expected_menu_gen: window.menu_generation }
      ] });
      assert.equal((await call("plan_query", { job_id: missing.job_id })).pause_reason, "insufficient_stock");
      assert.deepEqual(await probe(), empty);
      check(true, "missing ore in the real inventory reports a shortage without spending coal");
      await call("stop");
      consoleCmd("item replace entity @a inventory.0 with minecraft:raw_iron 2");
      await probe("reroute");
      const changed = await call("plan_submit", { request_id: "slot-replaced", wait_s: 3, steps: [
        { ...fire, expected_menu_gen: window.menu_generation }
      ] });
      assert.deepEqual(await probe(), before);
      assert.equal((await call("plan_query", { job_id: changed.job_id })).status, "failed");
      check(true, "slot replacement inside an open window aborts before the source click");
      await call("stop");
      assert.equal((await call("plan_submit", { request_id: "after-reroute", wait_s: 3,
        steps: [{ id: "reopen", type: "open_container", pos }] })).status, "completed");
      window = await menu();
    }
    {
      const mode = block === "minecraft:furnace" ? "opaque" : "external";
      await probe(mode);
      assert.equal((await menu()).slots.find(s => s.item?.item_id === "minecraft:raw_iron").owner_kind,
        mode === "opaque" ? "unknown" : "container");
      const start = await call("plan_submit", { request_id: mode, wait_s: 3, steps: [
        { ...fire, expected_menu_gen: window.menu_generation, confirm_ambiguous: true }
      ] });
      const blocked = await call("plan_query", { job_id: start.job_id });
      assert.equal(blocked.pause_reason, "ambiguous_slot", blocked.detail);
      assert.match(blocked.detail, /ownership/i);
      assert.deepEqual(await probe(), before);
      check(true, mode + " inventory slot blocks smelting without spending or reporting missing stock");
      await call("stop");
      assert.equal((await call("plan_submit", { request_id: "close-" + mode, wait_s: 3,
        steps: [{ id: "close", type: "close_container" }] })).status, "completed");
    }
    const fired = await call("plan_submit", { request_id: "smelt-" + block.split(":")[1], steps: [fire] });
    let loaded;
    for (let i = 0; i < 50; i++) {
      loaded = await probe();
      if (loaded.input > 0) break;
    }
    let result, afterSeq = fired.cursor;
    const deadline = Date.now() + 25000;
    do {
      result = await call("plan_query", { job_id: fired.job_id });
      if (["completed", "failed", "stopped", "paused", "blocked"].includes(result.status)) break;
      afterSeq = (await call("get_events", { job_id: fired.job_id, after: afterSeq,
        wait_mode: "attention", wait_s: 5 })).cursor;
    } while (Date.now() < deadline);
    const after = await probe();
    assert.equal(result.status, "completed", JSON.stringify([result.status, result.detail, result.receipt.operations, loaded, after]));
    assert.equal(loaded.input, 1);
    assert.equal(loaded.raw, 1);
    assert.equal(loaded.coal, 2);
    assert.deepEqual(after, { raw: 1, coal: 2, ingots: 1, input: 0, fuel: 0, output: 0, cursor: 0 });
    check(true, block + " consumed one ore and one coal, collected one ingot", { before, loaded, after });
  }
}
