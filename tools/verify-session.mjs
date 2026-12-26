import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { withBridge } from "./verify-feedback.mjs";

// The controller deliberately loses a response after a real placement. Independent HTTP
// observations, a new stdio client and the original request_id must agree on its effects.
export async function verifySession({ endpoint, session, home, call, check, command }) {
  const headers = sid => ({ Authorization: "Bearer " + endpoint.token, "Content-Type": "application/json",
    ...(sid && { "MCP-Session-Id": sid }) });
  const post = (sid, method, params, signal = AbortSignal.timeout(15000)) => fetch(endpoint.url, {
    method: "POST", signal, headers: headers(sid), body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const tool = (sid, name, args = {}, signal) => post(sid, "tools/call", { name, arguments: args }, signal);
  const close = sid => fetch(endpoint.url, { method: "DELETE", headers: headers(sid), signal: AbortSignal.timeout(3000) });
  const observer = (await post(null, "initialize", { protocolVersion: "2025-11-25", read_only: true,
    capabilities: {}, clientInfo: { name: "handoff-witness", version: "1" } })).headers.get("mcp-session-id");
  check(observer && (await tool(observer, "stop")).status === 403 &&
    (await tool(observer, "get_events", { wait_mode: "initiative" })).status === 403,
    "read-only sessions cannot stop or request autonomous work");
  const read = async (name, args = {}) => {
    const response = await tool(observer, name, args);
    const data = (await response.json()).result?.structuredContent;
    if (!data?.ok) throw Error("Observer could not read " + name);
    return data;
  };
  const before = await call("companion_status");
  const { verifySnapshotRetention } = await import("./verify-snapshots.mjs");
  await verifySnapshotRetention({ post, tool, close, read, call, check });
  const { x, y, z } = before.position;
  const pos = { x, y, z: z - 2 };
  const block = "minecraft:birch_log";
  const target = [pos.x, pos.y, pos.z].join(" ");
  const stock = async () => (await read("observe", { scope: "inventory", item_filter: block }))
    .inventory.reduce((total, stack) => total + stack.count, 0);
  const cell = async () => (await read("observe", { scope: "container", block_positions: [pos] })).containers[0].block_id;
  const until = async (condition, label) => {
    for (let i = 0; i < 100; i++) {
      if (await condition()) return check(true, label);
      await sleep(50);
    }
    throw Error(label);
  };
  command("setblock " + target + " air");
  command("clear @a " + block);
  command("give @a " + block + " 2");
  await until(async () => await stock() === 2 && await cell() === "minecraft:air", "two items and an empty placement cell");
  const request_id = "lost-placement-response";
  const plan = { request_id, budget: { max_steps: 2, max_ticks: 500, break_budget: 0, place_budget: 1 },
    steps: [{ id: "once", type: "place_block", pos, item_id: block, face: "up", auto_equip: true },
      { id: "hold", type: "wait", ticks: 300 }] };
  const lost = new AbortController();
  const pending = tool(session, "plan_submit", { ...plan, wait_s: 15 }, lost.signal);
  await until(async () => await cell() === block && await stock() === 1, "one world write before the original response");
  lost.abort();
  await assert.rejects(pending, { name: "AbortError" });
  const accepted = await read("plan_query", { request_id });
  await withBridge(home, async bridge => {
    const prior = await bridge("companion_status", {});
    check(prior.active_job_id === accepted.job_id && prior.controller === false,
      "a second client can reconcile the active job without taking control");
    await assert.rejects(bridge("stop", {}), /request failed/);
    check((await close(session)).ok && (await tool(session, "stop")).status === 404,
      "old session cannot stop work after release");
    await assert.rejects(bridge("plan_submit", plan), /request failed/);
    const status = await bridge("companion_status", {});
    const original = await bridge("plan_query", { request_id });
    const duplicate = await bridge("plan_submit", plan);
    check(status.control_generation > before.control_generation && status.instance_id === before.instance_id &&
      duplicate.deduplicated && duplicate.job_id === original.job_id && original.job_id === accepted.job_id,
      "a fresh state check and the original request recover the same job");
    const after = (await read("get_events")).cursor;
    const waiting = bridge("get_events", { after, job_id: original.job_id, wait_mode: "attention", wait_s: 10 });
    const stopped = await bridge("stop", {});
    const observed = await read("get_events", { after });
    const end = (await waiting).events.find(e => e.type === "plan_stopped");
    check(stopped.invalidated_job_id === original.job_id && end &&
      observed.events.some(e => e.seq === end.seq && e.type === end.type), "stop wakes the writer and remains visible independently");
  });
  const final = await read("plan_query", { request_id, detail: "full" });
  check(final.status === "stopped" && final.job_id === accepted.job_id &&
    final.receipt.operations.filter(op => op.kind === "place_block" && op.effects === "confirmed").length === 1 &&
    await cell() === block && await stock() === 1, "one confirmed placement, one spent item and no duplicate effects");
  command("setblock " + target + " air");
  command("clear @a " + block);
  await until(async () => await cell() === "minecraft:air" && await stock() === 0, "handoff fixture restored");
  await close(observer);
}
