import assert from "node:assert/strict";

export async function verifyTools({ call, consoleCmd, probe, check }) {
  const axe = "minecraft:iron_axe";
  const put = (slot, sample, damage, item = axe) =>
    consoleCmd(`item replace entity @a ${slot} with ${item}{Sample:"${sample}",Damage:${damage}}`);
  const act = async (request_id, step) => {
    const budget = { break_budget: step.type === "break_block" ? 1 : 0, place_budget: 0 };
    const job = await call("plan_submit", { request_id, wait_s: 5, budget, steps: [{ id: "tool", ...step }] });
    return call("plan_query", { job_id: job.job_id });
  };
  consoleCmd("tp @a 0.5 -60 0.5");
  consoleCmd("clear @a");
  consoleCmd("setblock 0 -60 2 minecraft:oak_log");
  put("hotbar.0", "worn", 249);
  put("inventory.3", "spare", 5);
  const before = await probe("tools");
  assert.deepEqual(before, { selected: 0, slot0: "worn/249", slot12: "spare/5", target: "Block{minecraft:oak_log}" });
  const equipped = await act("durable", { type: "equip_item", item_id: axe });
  assert.equal(equipped.status, "completed", equipped.detail);
  assert.deepEqual(await probe("tools"), { ...before, slot0: "spare/5", slot12: "worn/249" });
  check(true, "same ID equipment selects the healthier instance and preserves the displaced stack");
  const pos = { x: 0, y: -60, z: 2 };
  const click = { type: "use_block", pos, item_id: axe, auto_equip: true, auto_approach: false };
  for (const [key, extra] of Object.entries({
    hold: { use_ticks: 8 }, offhand: { hand: "off_hand" }, no_item: { item_id: undefined },
    empty: { empty_hand: true, item_id: undefined }
  })) {
    await assert.rejects(act("invalid-tool-" + key, { ...click, ...extra }), /INVALID_PARAMS/);
  }
  put("hotbar.0", "deny", 4);
  put("inventory.3", "backup", 5);
  await probe("tools");
  const tools = (await call("observe", { scope: "inventory" })).inventory.filter(i => i.item_id === axe);
  assert.deepEqual(tools.map(i => [i.slot, i.damage, i.max_damage]), [[0, 4, 250], [12, 5, 250]]);
  assert.notEqual(tools[0].nbt_hash, tools[1].nbt_hash);
  const swapped = await act("substitute", click);
  assert.equal(swapped.status, "completed", swapped.detail);
  assert.deepEqual(await probe("tools"), { selected: 0, slot0: "backup/6", slot12: "deny/4",
    target: "Block{minecraft:stripped_oak_log}", presses: "deny,backup" });
  const attempts = swapped.receipt.operations.filter(o => o.kind === "use_block");
  assert.deepEqual(attempts.map(o => o.effects), ["none", "confirmed"]);
  assert.match(attempts[0].detail, /iron_axe.*slot=0.*damage=4/);
  assert.match(attempts[1].detail, /iron_axe.*slot=0.*damage=5/);
  for (const [index, op] of attempts.entries()) assert.ok(op.detail.includes("nbt_hash=" + tools[index].nbt_hash));
  check(true, "one native rejection permits one authorized, distinct same-ID replacement");
  assert.equal((await act("substitute", click)).job_id, swapped.job_id);
  assert.equal((await probe("tools")).presses, undefined);
  for (const [id, first, spare, expected] of [
    ["normal", "normal", "backup", "normal"],
    ["no-spare", "deny", null, "deny"],
    ["equivalent", "deny", "deny", "deny"],
    ["both-denied", "deny", "deny2", "deny,deny2"],
    ["no-authorization", "deny", "backup", "deny"],
    ["pass", "pass", "backup", "pass"],
    ["accepted", "accepted", "backup", "accepted"],
    ["occluded", "deny_wall", "backup", "deny_wall"]
  ]) {
    consoleCmd("clear @a");
    consoleCmd("setblock 0 -60 2 minecraft:oak_log");
    put("hotbar.0", first, 9);
    if (spare) put("inventory.3", spare, 9);
    const initial = await probe("tools");
    const job = await act("tools-" + id, { ...click, auto_equip: id !== "no-authorization" });
    const after = await probe("tools");
    assert.equal(job.status, ["normal", "accepted"].includes(id) ? "completed" : "failed", id + " " + job.detail);
    const changed = id === "normal" ? { slot0: "normal/10", target: "Block{minecraft:stripped_oak_log}" } :
      ["both-denied", "occluded"].includes(id) ? { slot0: spare + "/9", slot12: first + "/9" } : {};
    assert.deepEqual(after, { ...initial, ...changed, presses: expected }, id);
    if (id === "no-spare") assert.match(job.detail, /no distinct usable spare.*inventory/i);
    check(true, "tool interaction " + id + " verifies each native input and both slots");
  }
  consoleCmd("fill 0 -60 1 0 -58 1 air");
  consoleCmd("clear @a");
  consoleCmd("setblock 0 -60 2 dirt");
  const shovel = "minecraft:iron_shovel";
  put("hotbar.0", "deny", 1, shovel);
  put("hotbar.8", "ready", 1, shovel);
  await probe("tools");
  const path = await act("shovel", { ...click, item_id: shovel });
  assert.equal(path.status, "completed", path.detail);
  assert.deepEqual(await probe("tools"), { selected: 8, slot0: "deny/1", slot8: "ready/2",
    target: "Block{minecraft:dirt_path}", presses: "deny,ready" });
  consoleCmd("setblock 0 -60 2 chest");
  await probe("tools");
  const chest = await act("tool-chest", { type: "use_block", pos, use_ticks: 16 });
  assert.equal(chest.status, "completed");
  assert.match(chest.receipt.operations.at(-1).detail, /opened_menu.*iron_shovel.*slot=8.*damage=2.*menu/i);
  assert.deepEqual((await call("observe", { scope: "menu" })).menu.open_pos, pos);
  assert.deepEqual(await probe("tools"), { selected: 8, slot0: "deny/1", slot8: "ready/2",
    target: "Block{minecraft:chest}", presses: "ready" });
  await act("close-tools", { type: "close_container" });
  await act("reset-tools", { type: "select_hotbar", hotbar_slot: 0 });
  check(true, "other tool uses a hotbar alternative, then chest opening ends a held press without swapping");
  consoleCmd("clear @a");
  consoleCmd("setblock 0 -60 2 stone");
  const pick = "minecraft:iron_pickaxe";
  put("hotbar.0", "worn", 249, pick);
  put("inventory.3", "spare", 8, pick);
  await probe("tools");
  const dig = { type: "break_block", pos, auto_equip: true, auto_approach: false };
  const broken = await act("durable-break", dig);
  assert.equal(broken.status, "completed", broken.detail);
  assert.deepEqual(await probe("tools"), { selected: 0, slot0: "spare/9", slot12: "worn/249",
    target: "Block{minecraft:air}" });
  check(true, "auto mining preserves a worn tool and uses the durable instance");
  consoleCmd("setblock 0 -60 2 stone");
  consoleCmd("clear @a");
  put("hotbar.0", "switch", 10, pick);
  await probe("tools");
  const interrupted = await act("changed-break", dig);
  const actual = await probe("tools");
  assert.equal(interrupted.status, "failed", JSON.stringify(actual));
  assert.deepEqual(actual, { selected: 0, slot0: "changed/10", target: "Block{minecraft:stone}" });
  assert.equal(interrupted.remaining_break_budget, 1);
  assert.match(interrupted.detail, /tool.*changed/i);
  check(true, "replacing only the tool data cancels an active break without transferring progress");
  put("hotbar.0", "spent", 250, pick);
  const spent = await probe("tools");
  assert.equal(spent.slot0, "spent/250");
  const refused = await act("spent-break", dig);
  assert.deepEqual(await probe("tools"), spent);
  assert.equal(refused.remaining_break_budget, 1);
  assert.match(refused.detail, /usable.*tool/i);
  check(true, "auto mining refuses a spent tool without losing the block or spending budget");
  consoleCmd("setblock 0 -60 2 oak_log");
  put("hotbar.0", "replace", 10);
  await probe("tools");
  const held = await act("hold-replace", { type: "use_block", pos, use_ticks: 12, item_id: axe });
  assert.deepEqual(await probe("tools"), { selected: 0, slot0: "other/10", target: "Block{minecraft:oak_log}",
    presses: "replace" });
  assert.equal(held.receipt.operations.filter(o => o.kind === "use_block" && o.effects === "confirmed").length, 1);
  assert.match(held.receipt.operations.at(-1).detail, /hand.*changed/i);
  check(true, "an ordinary hold ends when the first click supplies a different stack with the same ID");
  consoleCmd("setblock 0 -60 2 lever[face=floor]");
  put("hotbar.0", "same_stack", 10);
  const swappedBetween = await act("hold-same-slot", { type: "use_block", pos, use_ticks: 12, item_id: axe });
  assert.deepEqual(await probe("tools"), { selected: 0, slot0: "same_stack/10", target: "Block{minecraft:lever}",
    presses: "same_stack" });
  assert.equal(swappedBetween.receipt.operations.filter(o => o.kind === "use_block" && o.effects === "confirmed").length, 1);
  check(swappedBetween.status === "failed", "a different stack with the same value and slot interrupts a held click");
  consoleCmd("clear @a");
  consoleCmd("setblock 0 -60 2 air");
}
