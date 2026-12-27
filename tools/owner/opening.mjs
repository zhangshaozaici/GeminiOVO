import assert from "node:assert/strict";

const pos = { x: 0, y: -60, z: 2 };
const air = "minecraft:air", stone = "minecraft:cobblestone", tool = "minecraft:stone_pickaxe";
const wrench = "rftoolsbase:smartwrench", machine = "rftoolspower:coalgenerator";
const open = { type: "open_container", pos };

export async function verifyOpening({ call, consoleCmd, probe, check }) {
  let seq = 0;
  const menu = async () => (await call("observe", { scope: "menu", detail: "full" })).menu;
  const hands = () => probe("hands");
  const act = async (...steps) => {
    const job = await call("plan_submit", { request_id: "opening-" + ++seq, wait_s: 6,
      steps: steps.map((s, i) => ({ id: "s" + i, ...s })) });
    return call("plan_query", { job_id: job.job_id });
  };
  async function prepare(main = air, off = air, block = machine) {
    await call("stop");
    if (!(await hands()).self) await act({ type: "close_container" });
    consoleCmd("tp @a 0.5 -59 2.5 0 90");
    consoleCmd("clear @a");
    consoleCmd("setblock 0 -60 2 air");
    consoleCmd("setblock 0 -60 3 air");
    consoleCmd("kill @e[type=item]");
    if (main !== air) consoleCmd("item replace entity @a weapon.mainhand with " + main);
    if (off !== air) consoleCmd("item replace entity @a weapon.offhand with " + off);
    consoleCmd("setblock 0 -60 2 " + block);
    const start = await hands();
    assert.deepEqual([start.main, start.off, start.self], [main, off, true]);
    return start;
  }

  const before = await prepare(wrench);
  const result = await act({ ...open, empty_hand: true });
  const after = await hands();
  assert.equal(after.clicks, before.clicks + 1);
  assert.equal(after.hit, "MAIN_HAND/UP/" + air);
  assert.equal(after.main, air);
  assert.deepEqual(after.bag, before.bag);
  assert.equal(after.self, false);
  assert.equal(result.status, "completed", result.detail);
  assert.equal((await menu()).container_id, after.window);
  check(true, "explicit empty hand preserves the tool and sends one aimed main-hand click");

  const start = await prepare(wrench);
  const job = await act(open, { type: "menu_click", slot_index: 0 });
  const actual = await hands();
  assert.equal(actual.clicks, start.clicks + 1);
  assert.equal(actual.hit, "MAIN_HAND/UP/" + wrench);
  assert.equal(actual.self, true);
  assert.equal(actual.main, wrench);
  assert.match(start.state, /facing=north/);
  assert.match(actual.state, /facing=east/);
  assert.equal((await menu()).menu_open, false);
  assert.notEqual(job.status, "completed");
  assert.deepEqual(job.receipt.operations.map(o => [o.kind, o.effects]), [["use_block", "confirmed"]]);
  const brief = await call("plan_query", { job_id: job.job_id, detail: "brief" });
  for (const detail of [job.detail, job.receipt.operations[0].detail, brief.detail]) {
    assert.match(detail, /menu_not_opened/);
    assert.match(detail, /accepted/);
    assert.match(detail, /block_changed/);
    assert.ok(detail.includes(wrench) && detail.includes("empty_hand=true"));
  }
  check(true, "a handled click that rotates the target credits the change without opening or clicking slots");

  const axe = await prepare("minecraft:stone_axe", air, "minecraft:oak_log");
  const stripped = await act(open);
  const used = await hands();
  assert.equal(used.clicks, axe.clicks + 1);
  assert.match(used.state, /stripped_oak_log/);
  assert.equal(used.damage, axe.damage + 1);
  assert.ok(used.self);
  assert.match(stripped.receipt.operations[0].detail, /hand_changed.*damage=0->1/);
  check(true, "a world change and tool damage survive the failed open");

  const chest = "minecraft:chest";
  await prepare(tool, air, chest);
  assert.equal((await act(open)).status, "completed");
  const original = await hands();
  assert.ok(!original.self);
  await probe("reuse");
  const stale = await act(open);
  const restored = await hands();
  assert.equal(restored.clicks, original.clicks + 1);
  assert.equal(restored.window, original.window);
  assert.notEqual(stale.status, "completed");
  const hidden = await menu();
  assert.ok(hidden.menu_open && hidden.blocked_reason === "source_unreadable");
  assert.deepEqual(hidden.slots, []);
  assert.equal(hidden.open_pos, null);
  assert.equal(hidden.carried, null);
  assert.match(stale.detail, /menu_unreadable/);
  assert.match((await call("plan_query", { job_id: stale.job_id, detail: "brief" })).detail, /menu_unreadable/);
  check(true, "a restored old window cannot supply a new opening, generation or readable slots");

  for (const [main, off, hit] of [
    [air, air, "MAIN_HAND/UP/" + air], [tool, air, "MAIN_HAND/UP/" + tool],
    [stone, air, "OFF_HAND/UP/" + air], [stone, tool, "OFF_HAND/UP/" + tool]
  ]) {
    const initial = await prepare(main, off);
    const full = await act(open);
    const observed = await hands();
    const view = await menu();
    assert.equal(observed.clicks, initial.clicks + 1);
    assert.equal(observed.hit, hit);
    assert.deepEqual([observed.main, observed.off, observed.bag], [main, off, initial.bag]);
    assert.ok(!observed.self && view.menu_open && view.menu_generation > 0);
    assert.equal(view.container_id, observed.window);
    assert.deepEqual(view.open_pos, pos);
    assert.equal(full.status, "completed", full.detail);
    const receipt = full.receipt.operations.at(-1);
    const short = await call("plan_query", { job_id: full.job_id, detail: "brief" });
    assert.equal(receipt.kind, "open_container");
    assert.equal(short.menu_opening, receipt.detail);
    assert.ok(receipt.detail.includes("menu_opened") && receipt.detail.includes(hit));
    assert.ok(receipt.detail.includes("generation=" + view.menu_generation));
  }
  check(true, "fixed target and pose yield one verified opening with a free hand, tool or held block");

  const both = await prepare(stone, stone);
  const blocked = await act(open);
  const safe = await hands();
  assert.match(blocked.detail, /both hands/i);
  assert.equal(safe.clicks, both.clicks);
  assert.ok(safe.self);
  assert.deepEqual(safe.bag, both.bag);
  check(true, "two risky hands cannot probe an unknown target");

  const startChest = await prepare(tool, air, chest);
  consoleCmd("item replace block 0 -60 2 container.0 with minecraft:coal 3");
  const opened = await act(open);
  const chestView = await menu();
  assert.ok(chestView.menu_open && chestView.menu_generation > 0);
  const click = { type: "menu_click", expected_menu_gen: chestView.menu_generation, slot_index: 0 };
  assert.equal((await act(click)).status, "completed");
  const carrying = await hands();
  assert.equal(carrying.cursor, 3);
  assert.equal(carrying.clicks, startChest.clicks + 1);
  assert.match((await act(open)).detail, /cursor/i);
  assert.deepEqual(await hands(), carrying);
  assert.equal((await act(click)).status, "completed");
  await call("protection", { action: "set_private_chest", pos });
  const locked = await menu();
  assert.equal(locked.blocked_reason, "access_revoked");
  assert.deepEqual(locked.slots, []);
  assert.equal(locked.carried, null);
  assert.equal(locked.open_pos, null);
  for (const detail of ["brief", "full"]) {
    const denied = await call("plan_query", { job_id: opened.job_id, detail });
    assert.doesNotMatch(JSON.stringify(denied), /menu_opened|minecraft:stone_pickaxe|minecraft:coal/);
  }
  await call("protection", { action: "remove_private_chest", pos });
  check(true, "opening cannot drop a carried stack and revoked windows hide opening details");

  const queued = await prepare(wrench);
  const request = { request_id: "queued-open", steps: [{ id: "wait", type: "wait", ticks: 160 },
    { id: "open", ...open, empty_hand: true }] };
  const waiting = await call("plan_submit", request);
  await call("stop");
  const replay = await call("plan_submit", request);
  assert.ok(replay.deduplicated && replay.job_id === waiting.job_id);
  assert.equal((await call("plan_query", { job_id: waiting.job_id })).status, "stopped");
  assert.equal((await hands()).clicks, queued.clicks);
  assert.equal((await act({ ...open, empty_hand: true })).status, "completed");
  assert.equal((await hands()).clicks, queued.clicks + 1);
  check(true, "stop cancels the pending open, replay is inert and a new request acts once");

  const station = await prepare(wrench);
  const smelt = await act({ type: "smelt", pos, recipe_id: "minecraft:iron_ingot_from_smelting_raw_iron", count: 1 });
  const rotated = await hands();
  assert.equal(rotated.clicks, station.clicks + 1);
  assert.ok(rotated.self);
  assert.match(rotated.state, /facing=east/);
  assert.match(smelt.detail, /menu_not_opened/);
  assert.deepEqual(smelt.receipt.operations.map(o => [o.kind, o.effects]), [["use_block", "confirmed"]]);
  check(true, "an implicit workstation open also settles the observed change without loading a slot");

  await prepare(tool, air, chest);
  assert.equal((await act(open)).status, "completed");
  const prior = await hands();
  consoleCmd("setblock 0 -60 3 minecraft:furnace");
  await probe("reuse");
  const wrongStation = await act({ type: "smelt", pos: { ...pos, z: 3 },
    recipe_id: "minecraft:iron_ingot_from_smelting_raw_iron", count: 1 });
  const unchanged = await hands();
  assert.equal(unchanged.clicks, prior.clicks + 1);
  assert.equal(unchanged.window, prior.window);
  assert.match(wrongStation.detail, /menu_unreadable/);
  assert.equal((await menu()).blocked_reason, "source_unreadable");
  check(true, "a workstation switch cannot relabel a restored chest window as the new furnace");
}
