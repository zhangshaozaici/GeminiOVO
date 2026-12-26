import assert from "node:assert/strict";
import { readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { id, until } from "./book.mjs";

// Runs after the same team has completed the initiative checks. All binding
// changes are confined to this server's synthetic home.
export async function verifyRevocation({ home, call, rpc, probe, check }) {
  const quest_id = id("A100");
  const wait = ticks => ({ id: "pause", type: "wait", ticks });
  async function scene() {
    await probe("message");
    const { cursor } = await call("get_events");
    const reply = await call("get_events", { after: cursor, wait_s: 4, wait_mode: "initiative" });
    const offer = reply.events.findLast(e => e.type === "idle_scene");
    assert.ok(offer?.quests?.candidates.some(row => row.quest_id === quest_id));
    return { scene_id: offer.scene_id, steps: [wait(3)] };
  }
  const old = await scene();
  await probe("lock");
  for (const args of [{ ...old, request_id: "locked-plain" }, { ...old, quest_id, request_id: "locked-quest" }]) {
    const reply = await rpc("tools/call", { name: "plan_submit", arguments: args });
    assert.equal((reply.structuredContent ?? JSON.parse(reply.content[0].text)).error_code, "STALE_SCENE");
    assert.ok(!(await call("companion_status")).active_job_id);
  }
  await probe("unlock");
  const fresh = await scene();
  assert.notEqual(fresh.scene_id, old.scene_id);
  const ordinary = await call("plan_submit", { ...fresh, request_id: "ordinary", wait_s: 5 });
  check(ordinary.status === "completed", "a lock retires either form of the proposal, fresh plain work remains available");

  const job = await call("plan_submit", { ...await scene(), quest_id, request_id: "revoked", steps: [wait(120)] });
  const query = () => call("plan_query", { job_id: job.job_id });
  await until(query, r => r.status === "waiting", "Expected active direction");
  const file = path.join(home, "binding.json");
  const original = await readFile(file);
  await unlink(file);
  try {
    await until(async () => {
      try { await query(); return false; }
      catch (error) {
        assert.match(error.message, /^MCP tools\/call HTTP 404$/);
        return true;
      }
    }, Boolean, "The old connection survived a binding change");
    check(true, "revocation also retires the original MCP connection");
    await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, read_only: true,
      clientInfo: { name: "revocation-witness", version: "1" } });
    const settled = await until(query, r => r.status === "invalidated", "Local binding removal was ignored");
    check(settled.completed_steps === 0 && settled.receipt.operations.length === 0,
      "an external unbind retires the active direction without a status refresh or new input");
  } finally {
    await writeFile(file, original);
  }
}
