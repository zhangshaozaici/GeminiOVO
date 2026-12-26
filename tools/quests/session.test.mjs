import { test } from "node:test";
import assert from "node:assert/strict";
import { measureSession } from "./session.mjs";
import { id } from "./book.mjs";

// Recorded shape of the MCP replies until the first continuation. Full world and
// ledger verification belongs to the disposable Forge servers.
test("a cost sample submits its offered line, then uses a fresh scene to finish after a natural pickup", async () => {
  const quest_id = id("A100");
  const item = "minecraft:oak_log";
  const position = { x: 0, y: -60, z: 0 };
  const supplies = new Map();
  const submitted = [];
  let scene = 0;
  const end = Error("second plan observed");
  const ctx = {
    definitions: [], check: assert.ok, switchSession() {}, failedSample() {},
    consoleCmd(cmd) {
      if (!cmd.startsWith("setblock ")) return;
      const [, x, y, z, block] = cmd.split(" ");
      supplies.set([+x, +y, +z].join(), block);
    },
    probe: () => ({ self: { bag: { 0: "iron_axe*1" }, chapters: {} } }),
    async call(name, args) {
      if (name === "companion_status") return { position, metrics: {} };
      return { containers: args.block_positions.map(p =>
        ({ access: "allowed", block_id: supplies.get([p.x, p.y, p.z].join()) })) };
    }
  };
  const bridge = async (name, args) => {
    const task = { item_id: item, task_id: id("A101"), condition: "item", progress: submitted.length,
      remaining: 2 - submitted.length };
    const row = { quest_id, tasks: [task], can_progress: true, completed: false };
    const ok = { ok: true };
    if (name === "get_events") {
      const quests = { candidates: [row], ...(submitted.length && { direction: quest_id }) };
      return { ...ok, events: [{ type: "idle_scene", scene_id: "offer-" + (++scene), quests }], cursor: scene * 10 };
    }
    if (name === "observe" && args.scope === "quests") return { ...ok, quests: { status: "ready", nodes: [row] } };
    if (name === "observe" && args.scope === "inventory") return { ...ok, inventory: [{ item_id: item, count: 1 }] };
    if (name === "observe" && args.scope === "blocks") {
      const blocks = [...supplies].filter(([, id]) => id === item).map(([key]) => {
        const [x, y, z] = key.split(",").map(Number);
        return { pos: { x, y, z } };
      });
      return { ...ok, blocks: { blocks } };
    }
    assert.equal(name, "plan_submit");
    assert.equal(args.quest_id, quest_id);
    assert.equal(args.scene_id, "offer-" + (submitted.length + 1));
    assert.equal(args.after, scene * 10);
    submitted.push(args);
    if (submitted.length === 2) throw end;
    return { ...ok, cursor: 11, brief_state: { job: { job_id: "cut", status: "completed" }, inventory_counts: { [item]: 1 } } };
  };
  await assert.rejects(measureSession(ctx, "focused", (_, run) => run(bridge)), e => e === end);
  assert.equal(submitted[0].steps.length, 2);
  assert.equal(submitted[1].budget.break_budget, 0);
  assert.equal(submitted[1].objective.inventory[item], 2);
});
