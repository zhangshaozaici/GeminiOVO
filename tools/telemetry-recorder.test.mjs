import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./telemetry-recorder.mjs", import.meta.url));
const privateText = "PRIVATE-DO-NOT-RECORD";

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "geminiovo 记录测试 "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function start(t, dir, ...args) {
  const child = spawn(process.execPath, [script, "--quiet", "--out", dir, "--interval", "500", ...args], {
    env: { ...process.env, GEMINI_OVO_FORGE_HOME: dir }, windowsHide: true,
  });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  const done = once(child, "close").then(([code]) => ({ code, output }));
  t.after(async () => {
    if (child.exitCode === null) child.kill("SIGKILL");
    await done;
  });
  return { child, done };
}

function read(dir, file) {
  const target = path.join(dir, file);
  return fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "";
}

async function until(condition, hint) {
  const deadline = Date.now() + 10000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, hint);
    await delay(40);
  }
}

test("quiet launcher leaves waiting and timeout diagnostics without a world or a stale lock", async t => {
  const dir = workspace(t);
  fs.writeFileSync(path.join(dir, ".recorder.pid"), "99999999");
  const { done } = start(t, dir, "--wait-timeout", "1");
  assert.deepEqual(await done, { code: 0, output: "" });
  assert.match(read(dir, "recorder.log"), /waiting/);
  assert.match(read(dir, "recorder.log"), /wait_timeout/);
  assert.equal(fs.existsSync(path.join(dir, ".recorder.pid")), false);
  assert.equal(fs.readdirSync(dir).some(name => name.endsWith(".ndjson")), false);
});

if (process.platform === "win32") {
  test("Windows launcher starts Node from an unrelated working directory with Unicode paths", async t => {
    const dir = workspace(t);
    const launcher = path.join(path.dirname(script), "start-telemetry-silent.vbs");
    const host = path.join(process.env.SystemRoot, "System32", "wscript.exe");
    const child = spawn(host, ["//B", "//NoLogo", launcher], {
      cwd: dir, windowsHide: true, timeout: 10000,
      env: { ...process.env, GEMINI_OVO_FORGE_HOME: dir, GEMINI_OVO_TELEMETRY_DIR: dir,
        GEMINI_OVO_TELEMETRY_IDLE_SECONDS: "1" },
    });
    const [code] = await once(child, "close");
    assert.equal(code, 0);
    assert.match(read(dir, "recorder.log"), /waiting[\s\S]*wait_timeout/);
    assert.equal(read(dir, "recorder-error.log"), "");
    assert.ok(!fs.existsSync(path.join(dir, ".recorder.pid")));
  });

  test("hidden Windows launch reports a missing recorder module", async t => {
    const dir = workspace(t);
    const launcher = path.join(dir, "start-telemetry-silent.vbs");
    fs.copyFileSync(path.join(path.dirname(script), path.basename(launcher)), launcher);
    const host = path.join(process.env.SystemRoot, "System32", "wscript.exe");
    const child = spawn(host, ["//B", "//NoLogo", launcher], {
      cwd: dir, windowsHide: true, timeout: 10000,
      env: { ...process.env, GEMINI_OVO_FORGE_HOME: dir, GEMINI_OVO_TELEMETRY_DIR: dir },
    });
    const [code] = await once(child, "close");
    assert.equal(code, 1);
    assert.match(read(dir, "recorder-error.log"), /node_exit/);
  });
}

test("invalid endpoint and quiet failures remain diagnosable without exposing the endpoint", async t => {
  const dir = workspace(t);
  fs.writeFileSync(path.join(dir, "runtime-endpoint.json"), JSON.stringify({
    url: "https://example.invalid/" + privateText, token: privateText,
  }));
  const { done } = start(t, dir, "--wait-timeout", "1");
  const result = await done;
  const errors = read(dir, "recorder-error.log");
  assert.match(errors, /invalid_endpoint/);
  assert.ok(![result.output, errors, read(dir, "recorder.log")].join("").includes(privateText));
});

test("real recorder polls read-only MCP, survives reconnect, records fresh receipts and separates worlds", async t => {
  const dir = workspace(t);
  const endpoint = path.join(dir, "runtime-endpoint.json");
  const calls = [];
  let initializes = 0, polls = 0, queries = 0, closed = 0, world = 1;
  const job = "job-" + privateText + "-7";
  const server = http.createServer(async (req, res) => {
    if (req.method === "DELETE") {
      closed++;
      res.writeHead(204).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const msg = JSON.parse(body);
    const reply = result => res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    if (msg.method === "initialize") {
      res.setHeader("MCP-Session-Id", "session-" + ++initializes);
      return reply({ protocolVersion: "2025-11-25" });
    }
    if (msg.method === "notifications/initialized") return res.writeHead(202).end();
    const { name, arguments: args } = msg.params;
    calls.push([name, args.after, req.headers.authorization === "Bearer " + privateText]);
    if (name === "get_events") {
      polls++;
      if (polls === 2) return res.writeHead(404).end();
      const events = world === 2 ? [] : polls === 1 ? [
        { type: "owner_chat", seq: 3, tick: 20, text: privateText, sender_uuid: privateText },
        { type: "plan_paused", seq: 4, tick: 21, job_id: job, detail: privateText },
      ] : polls === 3 ? [
        { type: "plan_completed", seq: 5, tick: 25, job_id: job },
      ] : [];
      const data = { ok: true, cursor: events.at(-1)?.seq ?? args.after, events,
        brief_state: { health: 20, inventory_counts: { [privateText]: 1 }, active_job_id: job },
        resync_required: polls === 1, earliest_seq: 3 };
      res.setHeader("Content-Type", "text/event-stream");
      const packet = { jsonrpc: "2.0", id: msg.id, result: { structuredContent: data } };
      return res.end("data: " + JSON.stringify(packet) + "\n\n");
    }
    if (name === "plan_query") {
      queries++;
      const finished = queries > 1;
      return reply({ structuredContent: { ok: true, job_id: job, status: finished ? "completed" : "paused",
        receipt_version: queries, delivery: { target: 3, received: finished ? 2 : 0, remaining: finished ? 1 : 3, pending: 1 },
        harvest: { confirmed: 4, stop_reason: "max_relocates_per_target" },
        receipt: { delivered_count: 9, operations: [{ kind: "break_block", detail: privateText }] },
        decision_trace: { recent_decisions: [privateText] }, metrics: { task_duration_ms: 31 } } });
    }
    const metrics = { tick_median_ms: 2, tick_p95_ms: 4, mcp_roundtrips: calls.length + 2,
      token_input: "unmeasured", token_output: "unmeasured", lookahead: { hits: 1, attempts: 2 } };
    return reply({ content: [{ type: "text", text: JSON.stringify({ ok: true, owner_bound: true,
      owner_name: privateText, metrics }) }] });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const publish = () => fs.writeFileSync(endpoint, JSON.stringify({
    url: "http://127.0.0.1:" + server.address().port + "/mcp", token: privateText,
    world_name: privateText, world_id: privateText, instance_id: privateText + world,
  }));
  const summaries = () => fs.readdirSync(dir).filter(f => f.endsWith(".summary.json"));
  const { child, done } = start(t, dir, "--watch", "--wait-timeout", "2");
  await until(() => read(dir, "recorder.log").includes("waiting"), "recorder did not enter waiting state");
  const duplicate = start(t, dir, "--wait-timeout", "1");
  assert.equal((await duplicate.done).code, 0);
  assert.equal(Number(read(dir, ".recorder.pid")), child.pid);
  publish();
  await until(() => queries >= 2 && polls >= 4, "same-world session did not recover");
  assert.deepEqual(calls.filter(([n]) => n === "get_events").slice(0, 3).map(c => c[1]), [0, 4, 4]);
  fs.unlinkSync(endpoint);
  await until(() => summaries().length === 1, "first summary missing");
  const first = JSON.parse(read(dir, summaries()[0]));
  assert.equal(first.jobs_recorded, 1);
  assert.equal(first.job_outcomes.completed, 1);
  assert.equal(first.total_delivered, 2);
  assert.equal(first.event_counts.owner_chat, 1);
  assert.equal(first.resync_count, 1);
  assert.equal(first.token_input, "unmeasured");
  assert.equal(first.lookahead_hit_rate, 0.5);
  assert.ok(first.tick_ms_summary.samples >= 2);
  const trace = read(dir, first.ndjson_file).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(trace[0].kind, "session_start");
  assert.equal(trace.at(-1).kind, "session_end");
  assert.equal(trace.filter(e => e.kind === "job_receipt").at(-1).harvest_summary.confirmed, 4);
  world++;
  const oldPolls = polls;
  publish();
  await until(() => polls > oldPolls, "new world not recorded");
  assert.equal(calls.filter(([n]) => n === "get_events").at(-1)[1], 0);
  fs.unlinkSync(endpoint);
  await until(() => summaries().length === 2, "second summary missing");
  assert.deepEqual(await done, { code: 0, output: "" });
  assert.ok(initializes >= 3 && closed >= 2);
  assert.ok(calls.every(([n, , authed]) => authed && ["get_events", "companion_status", "plan_query"].includes(n)));
  for (const file of fs.readdirSync(dir)) {
    assert.ok(!file.includes(privateText) && !read(dir, file).includes(privateText), "private data in telemetry");
  }
});
