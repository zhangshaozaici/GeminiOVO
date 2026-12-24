import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("split waits keep the caller's inventory selection across retries and observation cursors remain intact",
  { timeout: 10000 }, async (t) => {
    const calls = [];
    const observed = { ok: true, mode: "unchanged", snapshot_id: "s2", cursor: 9,
      events: [{ type: "owner_chat", seq: 9, text: "stop" }] };
    const server = createServer(async (req, res) => {
      if (req.method === "DELETE") return res.writeHead(204).end();
      let body = "";
      for await (const chunk of req) body += chunk;
      const { id, method, params } = JSON.parse(body);
      res.setHeader("Content-Type", "application/json");
      if (method === "initialize") {
        res.setHeader("MCP-Session-Id", "test");
        return res.end(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
      }
      calls.push(params);
      const args = params.arguments;
      let payload = observed;
      if (params.name === "plan_submit") {
        payload = { ok: true, job_id: args.request_id, status: "queued", submit_cursor: 7 };
      } else if (params.name === "get_events") {
        payload = calls.length === 2 ? { ok: true, long_poll_busy: true, retry_after_ms: 10, cursor: 7 }
          : { ok: true, cursor: 8, events: [], brief_state: {
            job: { job_id: args.job_id, status: "completed" },
            ...(args.watch_items && { inventory_counts: { "minecraft:stick": 4, "minecraft:coal": 0 }, free_slots: 2 }),
          } };
      }
      const result = { content: [{ type: "text", text: JSON.stringify(payload) }], isError: false };
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const home = mkdtempSync(join(tmpdir(), "ovo-watch-"));
    const endpoint = join(home, "runtime-endpoint.json");
    writeFileSync(endpoint, JSON.stringify({ url: `http://127.0.0.1:${server.address().port}/mcp`, token: "test" }));
    const child = spawn(process.execPath, [fileURLToPath(new URL("../plugin/forge-mcp-bridge.mjs", import.meta.url))], {
      env: { ...process.env, GEMINI_OVO_FORGE_HOME: home, GEMINI_OVO_BRIDGE_INLINE_WAIT: "" },
    });
    t.after(async () => {
      child.stdin.end();
      if (child.exitCode === null) await once(child, "exit");
      server.close();
      unlinkSync(endpoint);
      rmdirSync(home);
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    async function request(id, method, params) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      const rpc = JSON.parse((await lines.next()).value);
      assert.equal(rpc.id, id);
      return rpc.result;
    }
    await request(0, "initialize", {});
    const plan = { steps: [{ id: "w", type: "wait", ticks: 1 }], compact: true, wait_s: 2 };
    const watch = ["minecraft:stick", "minecraft:coal"];
    const result = await request(1, "tools/call", { name: "plan_submit",
      arguments: { ...plan, request_id: "first", watch_items: watch } });
    assert.deepEqual(calls.map(c => c.name), ["plan_submit", "get_events", "get_events"]);
    for (const call of calls) assert.deepEqual(call.arguments.watch_items, watch, call.name);
    assert.equal(result.structuredContent, undefined);
    assert.deepEqual(JSON.parse(result.content[0].text).brief_state, {
      job: { job_id: "first", status: "completed" },
      inventory_counts: { "minecraft:stick": 4, "minecraft:coal": 0 }, free_slots: 2,
    });
    await request(2, "tools/call", { name: "plan_submit", arguments: { ...plan, request_id: "second" } });
    assert.equal(calls.at(-1).arguments.watch_items, undefined);
    const observation = await request(3, "tools/call", { name: "observe",
      arguments: { scope: "inventory", compact: true, base_id: "s1", after: 8 } });
    assert.equal(calls.at(-1).arguments.after, 8);
    assert.deepEqual(JSON.parse(observation.content[0].text), observed);
  });
