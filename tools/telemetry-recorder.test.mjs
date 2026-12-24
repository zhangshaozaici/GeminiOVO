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

  test("Windows launcher runs when both launcher and recorder live in a Unicode directory", async t => {
    const base = workspace(t);
    const scriptDir = path.join(base, "启动器 目录");
    const cwdDir = path.join(base, "工作 目录");
    const logDir = path.join(base, "日志 目录");
    fs.mkdirSync(scriptDir, { recursive: true });
    fs.mkdirSync(cwdDir, { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });
    const launcher = path.join(scriptDir, "start-telemetry-silent.vbs");
    fs.copyFileSync(path.join(path.dirname(script), "start-telemetry-silent.vbs"), launcher);
    fs.copyFileSync(script, path.join(scriptDir, "telemetry-recorder.mjs"));
    const host = path.join(process.env.SystemRoot, "System32", "wscript.exe");
    const child = spawn(host, ["//B", "//NoLogo", launcher], {
      cwd: cwdDir, windowsHide: true, timeout: 10000,
      env: {
        ...process.env, GEMINI_OVO_FORGE_HOME: logDir, GEMINI_OVO_TELEMETRY_DIR: logDir,
        GEMINI_OVO_TELEMETRY_IDLE_SECONDS: "1",
      },
    });
    const [code] = await once(child, "close");
    assert.equal(code, 0);
    assert.match(read(logDir, "recorder.log"), /waiting[\s\S]*wait_timeout/);
    assert.equal(read(logDir, "recorder-error.log"), "");
    assert.ok(!fs.existsSync(path.join(logDir, ".recorder.pid")));
  });
}

test("invalid endpoint and quiet failures remain diagnosable without exposing the endpoint", async t => {
  const cases = [
    { name: "https_url", body: JSON.stringify({ url: "https://example.invalid/" + privateText, token: privateText }), code: /invalid_endpoint/ },
    { name: "bad_port", body: JSON.stringify({ url: "http://127.0.0.1:99999/mcp", token: privateText }), code: /invalid_endpoint/ },
    { name: "non_object_json", body: "null", code: /invalid_endpoint/ },
    { name: "missing_token", body: JSON.stringify({ url: "http://127.0.0.1:38472/mcp" }), code: /missing_token/ },
    { name: "permanent_malformed", body: `{"url":"http://127.0.0.1:38472/mcp","token":"${privateText}"`, code: /invalid_endpoint/ },
  ];
  for (const tc of cases) {
    const dir = path.join(workspace(t), tc.name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "runtime-endpoint.json"), tc.body);
    const { done } = start(t, dir, "--wait-timeout", "1");
    const result = await done;
    assert.equal(result.code, 0, tc.name);
    assert.equal(result.output, "", tc.name);
    const errors = read(dir, "recorder-error.log");
    assert.match(errors, tc.code, tc.name);
    assert.match(read(dir, "recorder.log"), /wait_timeout/, tc.name);
    assert.equal(fs.existsSync(path.join(dir, ".recorder.pid")), false, tc.name);
    assert.ok(![result.output, errors, read(dir, "recorder.log")].join("").includes(privateText), tc.name);
  }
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
    pairing_link: "http://127.0.0.1:9/pair?code=" + privateText,
    world_name: privateText, world_id: privateText, instance_id: privateText + world,
  }));
  const summaries = () => fs.readdirSync(dir).filter(f => f.endsWith(".summary.json"));
  const { child, done } = start(t, dir, "--watch", "--wait-timeout", "2");
  await until(() => read(dir, "recorder.log").includes("waiting"), "recorder did not enter waiting state");
  const duplicateWhileWaiting = start(t, dir, "--wait-timeout", "1");
  assert.deepEqual(await duplicateWhileWaiting.done, { code: 0, output: "" });
  assert.equal(Number(read(dir, ".recorder.pid")), child.pid);
  assert.match(read(dir, "recorder.log"), /already_running/);
  publish();
  await until(() => queries >= 2 && polls >= 4, "same-world session did not recover");
  assert.deepEqual(calls.filter(([n]) => n === "get_events").slice(0, 3).map(c => c[1]), [0, 4, 4]);
  const dupLogBefore = read(dir, "recorder.log").match(/already_running/g)?.length ?? 0;
  const duplicateWhileRecording = start(t, dir, "--wait-timeout", "1");
  assert.deepEqual(await duplicateWhileRecording.done, { code: 0, output: "" });
  assert.equal(Number(read(dir, ".recorder.pid")), child.pid);
  const dupLogAfter = read(dir, "recorder.log").match(/already_running/g)?.length ?? 0;
  assert.equal(dupLogAfter, dupLogBefore + 1, "duplicate start while recording must log already_running");
  fs.unlinkSync(endpoint);
  await until(() => summaries().length === 1, "first summary missing");
  const first = JSON.parse(read(dir, summaries()[0]));
  assert.equal(first.end_reason, "endpoint_removed");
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
  assert.equal(fs.existsSync(path.join(dir, ".recorder.pid")), false);
  const mainLog = read(dir, "recorder.log");
  assert.match(mainLog, /waiting/);
  assert.match(mainLog, /recording /);
  assert.match(mainLog, /first_sample /);
  assert.match(mainLog, /reconnected/);
  assert.match(mainLog, /saved .* endpoint_removed/);
  assert.match(read(dir, "recorder-error.log"), /retry http_404/);
  assert.ok(initializes >= 3 && closed >= 2);
  assert.ok(calls.every(([n, , authed]) => authed && ["get_events", "companion_status", "plan_query"].includes(n)));
  const url = "http://127.0.0.1:" + server.address().port + "/mcp";
  for (const file of fs.readdirSync(dir)) {
    const content = read(dir, file);
    assert.ok(!file.includes(privateText) && !content.includes(privateText), "private data in telemetry");
    assert.ok(!content.includes(url), "endpoint URL leaked in telemetry");
  }
});

function createSimpleMcpServer(t, { onEvents } = {}) {
  let initializes = 0;
  let closed = 0;
  const eventCursors = [];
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
    if (name === "get_events") {
      eventCursors.push(args.after);
      const payload = onEvents ? onEvents(args, eventCursors.length) : { ok: true, cursor: args.after, events: [] };
      return reply({ structuredContent: payload });
    }
    return reply({ structuredContent: { ok: true, owner_bound: true, metrics: { tick_median_ms: 1, tick_p95_ms: 2 } } });
  });
  return {
    async listen() {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      t.after(() => { server.closeAllConnections(); server.close(); });
      return `http://127.0.0.1:${server.address().port}/mcp`;
    },
    stats: () => ({ initializes, closed, eventCursors }),
  };
}

test("transient malformed endpoint mid-recording retries without tearing down the live session", async t => {
  const dir = workspace(t);
  const endpoint = path.join(dir, "runtime-endpoint.json");
  const mcp = createSimpleMcpServer(t, {
    onEvents: (args, poll) => poll === 1
      ? { ok: true, cursor: 7, events: [{ type: "plan_paused", seq: 7, tick: 10 }] }
      : { ok: true, cursor: args.after, events: [] },
  });
  const url = await mcp.listen();
  const validEp = JSON.stringify({
    url, token: privateText, instance_id: "inst-1", world_id: "world-1", pairing_link: "geminiovo://" + privateText,
  });
  fs.writeFileSync(endpoint, validEp);
  const { done } = start(t, dir, "--watch", "--wait-timeout", "3");
  await until(() => read(dir, "recorder.log").includes("first_sample"), "first sample missing");
  fs.writeFileSync(endpoint, `{"url":"${url}","token":"${privateText}"`);
  await until(() => read(dir, "recorder-error.log").includes("retry invalid_endpoint"), "transient syntax error not logged");
  fs.writeFileSync(endpoint, validEp);
  await until(() => mcp.stats().eventCursors.length >= 2, "recorder did not resume polling after malformed write");
  assert.equal(mcp.stats().initializes, 1, "live session should not be torn down on transient malformed JSON");
  assert.equal(mcp.stats().closed, 0, "live session should not be closed on transient malformed JSON");
  assert.deepEqual(mcp.stats().eventCursors.slice(0, 2), [0, 7]);
  fs.unlinkSync(endpoint);
  await until(() => fs.readdirSync(dir).filter(f => f.endsWith(".summary.json")).length === 1, "summary missing");
  assert.deepEqual(await done, { code: 0, output: "" });
  const summaries = fs.readdirSync(dir).filter(f => f.endsWith(".summary.json"));
  assert.equal(summaries.length, 1);
  assert.equal(JSON.parse(read(dir, summaries[0])).end_reason, "endpoint_removed");
  for (const file of fs.readdirSync(dir)) {
    assert.ok(!read(dir, file).includes(privateText) && !read(dir, file).includes(url), "private data leaked");
  }
});

test("direct world_id switch settles previous session as instance_changed and resets cursor to 0", async t => {
  const dir = workspace(t);
  const endpoint = path.join(dir, "runtime-endpoint.json");
  let world = "world-a";
  const mcp = createSimpleMcpServer(t, {
    onEvents: args => world === "world-a" && args.after === 0
      ? { ok: true, cursor: 11, events: [{ type: "plan_paused", seq: 11, tick: 30 }] }
      : { ok: true, cursor: args.after, events: [] },
  });
  const url = await mcp.listen();
  const writeEp = worldId => fs.writeFileSync(endpoint, JSON.stringify({
    url, token: privateText, instance_id: "same-inst", world_id: worldId,
  }));
  writeEp("world-a-" + privateText);
  const { done } = start(t, dir, "--watch", "--wait-timeout", "2");
  await until(() => mcp.stats().eventCursors.includes(11), "world-a cursor did not advance");
  world = "world-b";
  const beforeSwitch = mcp.stats().eventCursors.length;
  writeEp("world-b-" + privateText);
  const summaries = () => fs.readdirSync(dir).filter(f => f.endsWith(".summary.json")).sort();
  await until(() => summaries().length === 1 && mcp.stats().eventCursors.length > beforeSwitch, "world-b did not start");
  assert.equal(mcp.stats().eventCursors[beforeSwitch], 0, "world switch must reset event cursor to 0");
  fs.unlinkSync(endpoint);
  await until(() => summaries().length === 2, "second summary missing");
  assert.deepEqual(await done, { code: 0, output: "" });
  const parsed = summaries().map(f => JSON.parse(read(dir, f)));
  const reasons = parsed.map(s => s.end_reason).sort();
  assert.deepEqual(reasons, ["endpoint_removed", "instance_changed"]);
  assert.notEqual(parsed[0].ndjson_file, parsed[1].ndjson_file);
  assert.match(read(dir, "recorder.log"), /saved .* instance_changed/);
  for (const file of fs.readdirSync(dir)) {
    assert.ok(!file.includes(privateText) && !read(dir, file).includes(privateText) && !read(dir, file).includes(url));
  }
});

test("transient OS lock on runtime-endpoint.json mid-recording recovers without losing the live session", async t => {
  if (process.platform !== "win32" && process.getuid?.() === 0) {
    t.skip("root bypasses chmod 000");
  }
  const dir = workspace(t);
  const endpoint = path.join(dir, "runtime-endpoint.json");
  const mcp = createSimpleMcpServer(t, {
    onEvents: (args, poll) => poll === 1
      ? { ok: true, cursor: 5, events: [{ type: "plan_paused", seq: 5, tick: 12 }] }
      : { ok: true, cursor: args.after, events: [] },
  });
  const url = await mcp.listen();
  fs.writeFileSync(endpoint, JSON.stringify({
    url, token: privateText, instance_id: "inst-lock", world_id: "world-lock",
  }));
  const { done } = start(t, dir, "--watch", "--wait-timeout", "3");
  await until(() => read(dir, "recorder.log").includes("first_sample"), "first sample missing");
  const pollsBeforeLock = mcp.stats().eventCursors.length;
  let releaseLock;
  if (process.platform === "win32") {
    const locker = spawn("powershell.exe", [
      "-NoProfile", "-Command",
      "$f=[IO.File]::Open($env:LOCK_TARGET,'Open','ReadWrite','None'); [Console]::Out.WriteLine('LOCKED'); [Console]::Out.Flush(); [Console]::In.ReadLine() | Out-Null; $f.Close()",
    ], { env: { ...process.env, LOCK_TARGET: endpoint }, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    let lockerOut = "";
    locker.stdout.on("data", chunk => { lockerOut += chunk; });
    const lockerDone = once(locker, "close");
    releaseLock = async () => {
      if (locker.exitCode !== null) return;
      try { locker.stdin.end("\n"); } catch {}
      const timer = setTimeout(() => {
        if (locker.exitCode === null) locker.kill("SIGKILL");
      }, 2000);
      try { await lockerDone; } finally { clearTimeout(timer); }
    };
    t.after(releaseLock);
    await until(() => lockerOut.includes("LOCKED"), "Windows exclusive lock was not acquired");
    await until(() => read(dir, "recorder-error.log").includes("retry EBUSY"), "transient EBUSY not logged");
  } else {
    releaseLock = async () => {
      try { fs.chmodSync(endpoint, 0o600); } catch {}
    };
    t.after(releaseLock);
    fs.chmodSync(endpoint, 0o000);
    await until(() => read(dir, "recorder-error.log").includes("retry EACCES"), "transient EACCES not logged");
  }
  await releaseLock();
  await until(() => mcp.stats().eventCursors.length > pollsBeforeLock, "recorder did not resume after unlock");
  assert.equal(mcp.stats().initializes, 1, "live session must survive transient endpoint file lock");
  assert.equal(mcp.stats().closed, 0, "live session must not close on transient endpoint file lock");
  assert.equal(mcp.stats().eventCursors[pollsBeforeLock], 5);
  fs.unlinkSync(endpoint);
  await until(() => fs.readdirSync(dir).filter(f => f.endsWith(".summary.json")).length === 1, "summary missing");
  assert.deepEqual(await done, { code: 0, output: "" });
  assert.equal(read(dir, "recorder-error.log").includes("fatal"), false);
  for (const file of fs.readdirSync(dir)) {
    assert.ok(!read(dir, file).includes(privateText) && !read(dir, file).includes(url));
  }
});

test("permanently malformed endpoint mid-recording closes cleanly with connection_lost in single-world mode", async t => {
  const dir = workspace(t);
  const endpoint = path.join(dir, "runtime-endpoint.json");
  const mcp = createSimpleMcpServer(t);
  const url = await mcp.listen();
  fs.writeFileSync(endpoint, JSON.stringify({
    url, token: privateText, instance_id: "inst-bad", world_id: "world-bad",
  }));
  const { done } = start(t, dir);
  await until(() => read(dir, "recorder.log").includes("first_sample"), "first sample missing");
  fs.writeFileSync(endpoint, `{"url":"${url}","token":"${privateText}"`);
  assert.deepEqual(await done, { code: 0, output: "" });
  const summaries = fs.readdirSync(dir).filter(f => f.endsWith(".summary.json"));
  assert.equal(summaries.length, 1);
  assert.equal(JSON.parse(read(dir, summaries[0])).end_reason, "connection_lost");
  assert.match(read(dir, "recorder-error.log"), /retry invalid_endpoint/);
  assert.equal(fs.existsSync(path.join(dir, ".recorder.pid")), false);
  for (const file of fs.readdirSync(dir)) {
    if (file === "runtime-endpoint.json") continue;
    assert.ok(!read(dir, file).includes(privateText) && !read(dir, file).includes(url));
  }
});

test("records missing_receipts, disconnect_count, unavailable_metrics, and distinguishes null from valid zero", async t => {
  const dir = workspace(t);
  const endpoint = path.join(dir, "runtime-endpoint.json");
  let polls = 0;
  let planQueries = 0;
  let initializes = 0;
  const server = http.createServer(async (req, res) => {
    if (req.method === "DELETE") {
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
    if (name === "get_events") {
      polls++;
      if (polls === 2) return res.writeHead(502).end();
      const events = polls === 1 ? [
        { type: "plan_completed", seq: 1, tick: 10, job_id: "job-gap-1" },
        { type: "self_rescue", seq: 2, tick: 11, kind: "in_flight_write_danger", requires_decision: true },
      ] : [];
      return reply({ structuredContent: { ok: true, cursor: polls === 1 ? 2 : args.after, events } });
    }
    if (name === "plan_query") {
      planQueries++;
      return res.writeHead(500).end();
    }
    return reply({
      structuredContent: {
        ok: true,
        owner_bound: true,
        companion_present: true,
        metrics: {
          tick_median_ms: null,
          tick_p95_ms: null,
          max_main_thread_stall_ms: null,
          stop_latency_ms: null,
          memory_used_mb: 64,
          loaded_chunks_count: 0,
          physics_advance_count: 0,
          model_wakeups: 0,
          mcp_roundtrips: 0,
          recorder_mcp_calls: 3,
          total_mcp_calls: 3,
          lookahead: { attempts: 0, hits: 0, invalidations: 0, wasted_path_expansions: 0 },
          token_input: "unmeasured",
          token_output: "unmeasured",
          cache_read_tokens: "unmeasured",
          host_cost_usd: "unmeasured",
        },
      },
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  fs.writeFileSync(endpoint, JSON.stringify({ url, token: privateText, instance_id: "inst-gap", world_id: "world-gap" }));

  const { done } = start(t, dir, "--watch", "--wait-timeout", "3");
  await until(() => planQueries >= 3 && polls >= 3, "missing_receipt retry loop did not exhaust");
  fs.unlinkSync(endpoint);
  await until(() => fs.readdirSync(dir).filter(f => f.endsWith(".summary.json")).length === 1, "summary missing");
  assert.deepEqual(await done, { code: 0, output: "" });

  const summaryFile = fs.readdirSync(dir).find(f => f.endsWith(".summary.json"));
  const summary = JSON.parse(read(dir, summaryFile));
  assert.equal(summary.missing_receipts, 1);
  assert.equal(summary.disconnect_count, 1);
  assert.equal(summary.mcp_roundtrip_source, "server_separated");
  assert.equal(summary.agent_mcp_roundtrips, 0);
  assert.equal(summary.recorder_mcp_calls_server, 3);
  assert.equal(summary.model_wakeups, 0);
  assert.equal(summary.hurt_count, 0);
  assert.equal(summary.stop_count, 0);
  assert.equal(summary.max_stop_latency_ms, null);
  assert.equal(summary.tick_ms_summary.median_avg, null);
  assert.equal(summary.tick_ms_summary.p95_avg, null);
  assert.equal(summary.loaded_chunks_min_max.min, 0);
  assert.equal(summary.physics_advance_final, 0);
  assert.equal(summary.lookahead_hit_rate, null);
  assert.equal(summary.total_delivered, 0);
  assert.equal(summary.host_cost_usd, "unmeasured");
  for (const metric of ["tick_median_ms", "tick_p95_ms", "max_main_thread_stall_ms", "stop_latency_ms", "token_input", "token_output", "cache_read_tokens", "host_cost_usd"]) {
    assert.ok(summary.unavailable_metrics.includes(metric), `expected ${metric} in unavailable_metrics`);
  }
  const ndjson = read(dir, summary.ndjson_file).trim().split("\n").map(line => JSON.parse(line));
  assert.ok(ndjson.some(e => e.kind === "missing_receipt" && e.attempts === 3));
  assert.ok(ndjson.some(e => e.kind === "disconnect" && e.error_code === "http_502"));
  assert.ok(ndjson.some(e => e.kind === "event" && e.event.type === "self_rescue" && e.event.requires_decision === true));
});

test("server-separated recorder_mcp_calls never double-subtracts and late delivery updates the same job", async t => {
  const dir = workspace(t);
  const endpoint = path.join(dir, "runtime-endpoint.json");
  let polls = 0;
  let queries = 0;
  const server = http.createServer(async (req, res) => {
    if (req.method === "DELETE") {
      res.writeHead(204).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const msg = JSON.parse(body);
    const reply = result => res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    if (msg.method === "initialize") {
      res.setHeader("MCP-Session-Id", "session-sep");
      return reply({ protocolVersion: "2025-11-25" });
    }
    if (msg.method === "notifications/initialized") return res.writeHead(202).end();
    const { name, arguments: args } = msg.params;
    if (name === "get_events") {
      polls++;
      const events = polls === 1
        ? [{ type: "plan_completed", seq: 1, tick: 10, job_id: "j-late", plan_rev: 1, receipt_version: 1 }]
        : polls === 2
          ? [{ type: "delivery_updated", seq: 2, tick: 18, job_id: "j-late", target: 4, received: 3, remaining: 1, pending: 1 }]
          : polls === 3
            ? [{ type: "plan_stopped", seq: 3, tick: 25, invalidated_job_id: "j-late", stop_latency_ms: 0 }]
            : [];
      return reply({ structuredContent: { ok: true, cursor: events.at(-1)?.seq ?? args.after, events } });
    }
    if (name === "plan_query") {
      queries++;
      const late = queries >= 2;
      return reply({
        structuredContent: {
          ok: true,
          job_id: "j-late",
          status: queries >= 3 ? "stopped" : "completed",
          plan_rev: 2,
          receipt_version: late ? 2 : 1,
          delivery: { target: 4, received: late ? 3 : 1, remaining: late ? 1 : 3, pending: late ? 1 : 3 },
          harvest: { matched: 5, confirmed: 4, skipped: 1, remaining: 0, failed: 0, stop_reason: "completed", truncated: false },
          receipt: {
            effects: "confirmed",
            delivered_count: 99,
            deficit_count: 0,
            operations: [{
              kind: "drop",
              effects: "confirmed",
              evidence_source: "server_direct",
              late_evidence_applied: late,
              issued_at_tick: 8,
              settled_at_tick: late ? 18 : 10,
              dropped_count: 4,
              delivered_count: late ? 3 : 1,
              pending_unknown_count: late ? 1 : 3,
            }],
          },
        },
      });
    }
    return reply({
      structuredContent: {
        ok: true,
        metrics: {
          tick_median_ms: 0,
          tick_p95_ms: 1.5,
          max_main_thread_stall_ms: 3.0,
          stop_latency_ms: polls >= 3 ? 0 : null,
          memory_used_mb: 80,
          loaded_chunks_count: 4,
          physics_advance_count: 20,
          model_wakeups: 1,
          mcp_roundtrips: 2,
          recorder_mcp_calls: polls * 3,
          total_mcp_calls: 2 + polls * 3,
          lookahead: { attempts: 2, hits: 0, invalidations: 0, wasted_path_expansions: 0 },
        },
      },
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  fs.writeFileSync(endpoint, JSON.stringify({ url, token: privateText, instance_id: "inst-sep", world_id: "world-sep" }));
  const { done } = start(t, dir, "--watch", "--wait-timeout", "3");
  await until(() => polls >= 3 && queries >= 3, "late delivery and stop polls did not finish");
  fs.unlinkSync(endpoint);
  await until(() => fs.readdirSync(dir).filter(f => f.endsWith(".summary.json")).length === 1, "summary missing");
  assert.deepEqual(await done, { code: 0, output: "" });

  const summary = JSON.parse(read(dir, fs.readdirSync(dir).find(f => f.endsWith(".summary.json"))));
  assert.equal(summary.mcp_roundtrip_source, "server_separated");
  assert.equal(summary.agent_mcp_roundtrips, 2);
  assert.equal(summary.agent_mcp_roundtrips_est, 2);
  assert.equal(summary.jobs_recorded, 1);
  assert.equal(summary.total_delivered, 3);
  assert.equal(summary.max_stop_latency_ms, 0);
  assert.equal(summary.tick_ms_summary.median_avg, 0);
  assert.equal(summary.lookahead_hit_rate, 0);
  assert.equal(summary.disconnect_count, 0);
  const ndjson = read(dir, summary.ndjson_file).trim().split("\n").map(line => JSON.parse(line));
  const lastReceipt = ndjson.filter(e => e.kind === "job_receipt").at(-1);
  assert.equal(lastReceipt.plan_rev, 2);
  assert.equal(lastReceipt.receipt_version, 2);
  assert.equal(lastReceipt.receipt.operations[0].issued_at_tick, 8);
  assert.equal(lastReceipt.receipt.operations[0].settled_at_tick, 18);
  assert.equal(lastReceipt.receipt.operations[0].late_evidence_applied, true);
});


test("a dedicated per-world usage export meters the host without copying prompts or recycling stale turns", async t => {
  for (const stale of [false, true]) {
    const dir = workspace(t);
    const endpoint = path.join(dir, "runtime-endpoint.json");
    const url = await createSimpleMcpServer(t).listen();
    fs.writeFileSync(endpoint, JSON.stringify({ url, token: privateText, instance_id: "sample", world_id: "local" }));
    const usage = path.join(dir, "usage.json");
    const { done } = start(t, dir, "--usage", usage, "--overlap", "inclusive");
    await until(() => read(dir, "recorder.log").includes("first_sample"), "missing first sample");
    fs.writeFileSync(usage, JSON.stringify([{ timestamp_ms: stale ? 1 : Date.now(),
      input_tokens: 100, cache_read_tokens: 60, output_tokens: 12, cost_usd: 0.03, prompt: privateText }]));
    fs.unlinkSync(endpoint);
    assert.equal((await done).code, 0);
    const text = read(dir, fs.readdirSync(dir).find(f => f.endsWith(".summary.json")));
    assert.ok(!text.includes(privateText));
    const summary = JSON.parse(text);
    assert.equal(summary.token_input, stale ? "unmeasured" : 100);
    assert.equal(summary.cache_read_tokens, stale ? "unmeasured" : 60);
    assert.equal(summary.token_output, stale ? "unmeasured" : 12);
    assert.equal(summary.host_cost_usd, stale ? "unmeasured" : 0.03);
    assert.equal(summary.unavailable_metrics.includes("token_input"), stale);
    assert.equal(summary.host_metering, stale ? "outside_session" : "measured");
  }
});
