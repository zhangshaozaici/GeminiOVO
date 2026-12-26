// Offline tests for the stdio bridge against a delayed local mock of the Forge HTTP MCP endpoint.
// The mock follows ServerRuntime.dispatchPlanSubmit / dispatchGetEvents and LocalMcpEndpoint.jsonRpcToolResult.
// These are not live Minecraft acceptance; host-side model inference counts are not metered here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const bridgePath = fileURLToPath(new URL("./forge-mcp-bridge.mjs", import.meta.url));
const ATTENTION = new Set([
  "owner_chat", "companion_hurt", "companion_died", "plan_completed", "plan_paused",
  "plan_blocked", "plan_failed", "plan_stopped", "protection_changed",
]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class MockForge {
  constructor(opts = {}) {
    this.opts = { completeAfterMs: 400, stopPublishes: true, ...opts };
    this.seq = 0;
    this.events = [];
    this.jobs = new Map();
    this.calls = [];
    this.waiters = new Set();
    this.timers = new Set();
    this.server = http.createServer((req, res) => this.handle(req, res));
  }

  async start() {
    await new Promise((r) => this.server.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${this.server.address().port}/mcp`;
    return this;
  }

  async close() {
    for (const t of this.timers) clearTimeout(t);
    for (const w of this.waiters) w();
    this.server.closeAllConnections?.();
    await new Promise((r) => this.server.close(r));
  }

  later(ms, fn) {
    if (!Number.isFinite(ms)) return;
    const t = setTimeout(() => { this.timers.delete(t); fn(); }, ms);
    this.timers.add(t);
  }

  publish(type, fields = {}) {
    this.events.push({ seq: ++this.seq, type, ...fields });
    for (const w of [...this.waiters]) w();
  }

  count(name, pred = () => true) {
    return this.calls.filter((c) => c.name === name && pred(c.args)).length;
  }

  ready(after, jobId) {
    return this.events.some((ev) => ev.seq > after && ATTENTION.has(ev.type)
      && (!jobId || !ev.type.startsWith("plan_") || ev.type === "plan_stopped" || !ev.job_id || ev.job_id === jobId));
  }

  async poll(after, waitS, jobId) {
    const deadline = Date.now() + Math.min(waitS, 45) * 1000;
    while (!this.ready(after, jobId) && Date.now() < deadline) {
      await new Promise((r) => {
        const done = () => { this.waiters.delete(done); clearTimeout(t); r(); };
        const t = setTimeout(done, deadline - Date.now());
        this.waiters.add(done);
      });
    }
    const events = this.events.filter((ev) => ev.seq > after);
    return { ok: true, cursor: events.length ? events.at(-1).seq : Math.max(after, this.seq), events };
  }

  brief(jobId) {
    const job = this.jobs.get(jobId);
    return { world_id: "w1", ...(job ? { job: { job_id: jobId, ...job } } : {}) };
  }

  async tool(name, args, req) {
    this.calls.push({ name, args, t: Date.now() });
    const hook = this.opts.hooks?.[name];
    if (hook) {
      const out = await hook(args, req, this);
      if (out !== undefined) return out;
    }
    switch (name) {
      case "plan_submit": {
        const w = args.wait_s;
        if (w !== undefined && (typeof w !== "number" || w < 0 || w > 45)) {
          return { ok: false, error_code: "INVALID_PARAMS", message: "wait_s must be a number from 0 to 45" };
        }
        const start = args.after ?? this.seq;
        const jobId = `job-${this.jobs.size + 1}`;
        const status = this.opts.submitStatus ?? "queued";
        this.jobs.set(jobId, { status: status === "queued" ? "running" : status, plan_rev: 1 });
        this.publish("plan_queued", { job_id: jobId });
        if (status === "queued") {
          this.later(this.opts.completeAfterMs, () => {
            const job = this.jobs.get(jobId);
            if (job.status !== "running") return;
            job.status = "completed";
            this.publish("plan_completed", { job_id: jobId, status: "completed" });
          });
        }
        const accepted = { ok: true, job_id: jobId, status, plan_rev: 1, request_id: args.request_id, queued_reason: "behind_active" };
        if (!w) return args.report_cursor === true ? { ...accepted, submit_cursor: start } : accepted;
        const polled = await this.poll(start, status === "queued" ? w : 0, jobId);
        const job = this.jobs.get(jobId);
        const out = { ...accepted, ...polled, status: job.status, plan_rev: job.plan_rev, brief_state: this.brief(jobId) };
        delete out.queued_reason;
        return out;
      }
      case "get_events": {
        const jobId = args.wait_mode === "attention" ? args.job_id : undefined;
        const polled = await this.poll(args.after ?? 0, args.wait_s ?? 0, jobId);
        if (args.brief_state && (jobId || this.ready(args.after ?? 0))) polled.brief_state = this.brief(jobId);
        return polled;
      }
      case "plan_modify": {
        const job = this.jobs.get(args.job_id);
        if (!job) return { ok: false, error_code: "UNKNOWN_JOB" };
        job.plan_rev++;
        return { ok: true, job_id: args.job_id, plan_rev: job.plan_rev };
      }
      case "stop":
        for (const [id, job] of this.jobs) {
          if (job.status !== "running") continue;
          job.status = "stopped";
          if (this.opts.stopPublishes) this.publish("plan_stopped", { job_id: id });
        }
        return { ok: true, stopped: true };
      default:
        return { ok: true, tool: name };
    }
  }

  handle(req, res) {
    if (req.method === "DELETE") {
      res.writeHead(204);
      return res.end();
    }
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", async () => {
      if (!raw.trim()) {
        res.writeHead(204);
        return res.end();
      }
      const msg = JSON.parse(raw);
      if (msg.method === "initialize") {
        res.writeHead(200, { "Content-Type": "application/json", "MCP-Session-Id": "session-1" });
        return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: {} } }));
      }
      if (msg.id === undefined) { res.writeHead(202); return res.end(); }
      const payload = await this.tool(msg.params?.name, msg.params?.arguments ?? {}, req);
      if (payload === null || res.destroyed) return;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: { structuredContent: payload, content: [{ type: "text", text: JSON.stringify(payload) }], isError: payload.ok === false },
      }));
    });
  }
}

async function startBridge(mock, env = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ovo-bridge-"));
  fs.writeFileSync(path.join(home, "runtime-endpoint.json"), JSON.stringify({ url: mock.url, token: "test-token", instance_id: "i1" }));
  const child = spawn(process.execPath, [bridgePath], {
    env: { ...process.env, GEMINI_OVO_FORGE_HOME: home, GEMINI_OVO_BRIDGE_INLINE_WAIT: "", ...env },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const pending = new Map();
  const order = [];
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    const msg = JSON.parse(line);
    order.push(msg.id);
    pending.get(msg.id)?.(msg);
  });
  let t0 = Date.now();
  const request = (id, method, params) => new Promise((resolve) => {
    const sent = Date.now();
    pending.set(id, (rpc) => resolve({ rpc, payload: rpc.result?.structuredContent, ms: Date.now() - sent, at: Date.now() - t0 }));
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  await request("init", "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  order.length = 0;
  return {
    order,
    tool: (id, name, args = {}) => request(id, "tools/call", { name, arguments: args }),
    mark: () => { t0 = Date.now(); },
    async close() {
      child.stdin.end();
      await new Promise((r) => (child.exitCode !== null ? r() : child.once("exit", r)));
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

async function withBridge(opts, env, fn) {
  const mock = await new MockForge(opts).start();
  const bridge = await startBridge(mock, env);
  try { return await fn(bridge, mock); }
  finally { await bridge.close(); await mock.close(); }
}

const steps = [{ id: "s1", type: "say", text: "hi" }];
const submit = (extra = {}) => ({ request_id: `r-${Math.random()}`, steps, ...extra });

async function interleave(bridge, firstCall) {
  bridge.mark();
  const first = firstCall();
  await sleep(60);
  const say = bridge.tool("say", "say", { text: "on my way" });
  const observe = bridge.tool("observe", "observe", { scope: "self" });
  const modify = bridge.tool("modify", "plan_modify", { job_id: "job-1", expected_rev: 1, tail_steps: steps });
  return { first: await first, say: await say, observe: await observe, modify: await modify };
}

test("prototype comparison: serialized wait vs separate wait vs split wait on a delayed endpoint", async (t) => {
  const completeAfterMs = 600;
  const rows = [];

  const a = await withBridge({ completeAfterMs }, { GEMINI_OVO_BRIDGE_INLINE_WAIT: "1" }, async (bridge, mock) => {
    const r = await interleave(bridge, () => bridge.tool("submit", "plan_submit", submit({ wait_s: 5 })));
    rows.push({ scenario: "A serialized plan_submit(wait_s)", order: bridge.order.join(">"), client_tool_calls: 4, http_tool_calls: mock.calls.length, round_trips_to_outcome: 1, say_ms: r.say.ms, modify_ms: r.modify.ms, observe_ms: r.observe.ms });
    return r;
  });
  assert.equal(a.first.payload.status, "completed");
  assert.ok(a.say.ms >= 350, `baseline say waits behind the submit wait (${a.say.ms}ms)`);
  assert.ok(a.modify.ms >= 350, `baseline plan_modify waits behind the submit wait (${a.modify.ms}ms)`);
  assert.ok(a.observe.ms < 300, `read-only observe never queues behind a waiting submit (${a.observe.ms}ms)`);

  const b = await withBridge({ completeAfterMs }, {}, async (bridge, mock) => {
    const r = await interleave(bridge, async () => {
      const acc = await bridge.tool("submit", "plan_submit", submit({ wait_s: 0, after: 0 }));
      return bridge.tool("wait", "get_events", { after: 0, wait_s: 5, wait_mode: "attention", summary: true, brief_state: true, job_id: acc.payload.job_id });
    });
    assert.equal(mock.count("get_events", (x) => x.continuation === true), 0, "user-initiated get_events must not set continuation");
    rows.push({ scenario: "B plan_submit(0) + get_events(wait_s)", order: bridge.order.join(">"), client_tool_calls: 5, http_tool_calls: mock.calls.length, round_trips_to_outcome: 2, say_ms: r.say.ms, modify_ms: r.modify.ms, observe_ms: r.observe.ms });
    return r;
  });
  assert.equal(b.first.payload.brief_state.job.status, "completed");
  assert.ok(b.say.ms < 300 && b.modify.ms < 300);

  const c = await withBridge({ completeAfterMs }, {}, async (bridge, mock) => {
    const r = await interleave(bridge, () => bridge.tool("submit", "plan_submit", submit({ wait_s: 5 })));
    rows.push({ scenario: "C split wait inside bridge", order: bridge.order.join(">"), client_tool_calls: 4, http_tool_calls: mock.calls.length, round_trips_to_outcome: 1, say_ms: r.say.ms, modify_ms: r.modify.ms, observe_ms: r.observe.ms });
    assert.equal(mock.count("plan_submit"), 1);
    assert.equal(mock.count("plan_submit", (x) => x.wait_s === 0 && x.report_cursor === true), 1);
    assert.equal(mock.count("get_events", (x) => x.job_id === "job-1" && x.wait_mode === "attention" && x.after === 0 && x.continuation === true), 1);
    assert.equal(bridge.order.at(-1), "submit", "the merged submit result arrives after the interleaved calls");
    return r;
  });
  assert.ok(c.say.ms < 300 && c.modify.ms < 300 && c.observe.ms < 300, JSON.stringify(rows.at(-1)));
  assert.equal(c.modify.payload.plan_rev, 2);
  const merged = c.first.payload;
  assert.equal(merged.ok, true);
  assert.equal(merged.status, "completed");
  assert.equal(merged.plan_rev, 2);
  assert.equal(merged.brief_state.job.job_id, "job-1");
  assert.deepEqual(merged.events.map((e) => e.type), ["plan_queued", "plan_completed"]);
  assert.equal(merged.cursor, 2);
  assert.equal(merged.submit_cursor, undefined);
  assert.equal(merged.queued_reason, undefined);
  assert.equal(JSON.parse(c.first.rpc.result.content[0].text).status, "completed");
  assert.ok(c.first.ms >= completeAfterMs - 50 && c.first.ms < completeAfterMs + 800, `${c.first.ms}ms`);

  t.diagnostic(JSON.stringify(rows));
  t.diagnostic("host model inference requests: unmeasured (needs host-side metering); round_trips_to_outcome counts client tool calls before the job outcome is known");
});

test("stop during a split wait answers at once and ends the wait without resubmitting", async () => {
  for (const stopPublishes of [true, false]) {
    await withBridge({ completeAfterMs: Infinity, stopPublishes }, {}, async (bridge, mock) => {
      const pending = bridge.tool("submit", "plan_submit", submit({ wait_s: 10 }));
      await sleep(100);
      const stop = await bridge.tool("stop", "stop", { reason: "owner" });
      assert.ok(stop.ms < 300);
      const res = await pending;
      assert.ok(res.ms < 2000, `wait must end promptly after stop (${res.ms}ms, stopPublishes=${stopPublishes})`);
      assert.equal(res.payload.ok, true);
      assert.equal(res.payload.status, "stopped");
      assert.equal(res.payload.events.some((e) => e.type === "plan_stopped"), stopPublishes);
      assert.equal(mock.count("plan_submit"), 1);
    });
  }
});

test("an ordinary timeout returns a snapshot and leaves the job untouched", async () => {
  await withBridge({ completeAfterMs: Infinity }, {}, async (bridge, mock) => {
    const res = await bridge.tool("submit", "plan_submit", submit({ wait_s: 0.3 }));
    assert.ok(res.ms >= 250 && res.ms < 1500, `${res.ms}ms`);
    assert.equal(res.payload.ok, true);
    assert.equal(res.payload.status, "running");
    assert.deepEqual(res.payload.events.map((e) => e.type), ["plan_queued"]);
    assert.equal(res.payload.cursor, 1);
    assert.equal(mock.jobs.get("job-1").status, "running");
    assert.equal(mock.count("plan_submit"), 1);
    assert.equal(mock.seq, 1, "waiting publishes nothing and changes nothing");
  });
});

test("a dropped connection mid-wait never resubmits the accepted plan", async () => {
  const hooks = {
    get_events: async (args, req) => {
      if (!args.job_id) return undefined;
      await sleep(100);
      req.socket.destroy();
      return null;
    },
  };
  await withBridge({ completeAfterMs: Infinity, hooks }, {}, async (bridge, mock) => {
    const res = await bridge.tool("submit", "plan_submit", submit({ wait_s: 5, after: 0 }));
    assert.equal(res.rpc.error, undefined);
    assert.equal(res.payload.ok, true);
    assert.equal(res.payload.job_id, "job-1");
    assert.equal(res.payload.wait_interrupted, true);
    assert.equal(res.payload.cursor, 0, "resume from the submit cursor so nothing is lost");
    assert.match(res.payload.detail, /do not resubmit/i);
    const say = await bridge.tool("say", "say", { text: "still here" });
    assert.equal(say.payload.ok, true);
    assert.equal(mock.count("plan_submit"), 1);
  });
});

test("immediate settlement, rejection and invalid wait options keep plan_submit semantics", async () => {
  await withBridge({ submitStatus: "completed" }, {}, async (bridge, mock) => {
    const res = await bridge.tool("dedup", "plan_submit", submit({ wait_s: 30 }));
    assert.ok(res.ms < 500, `${res.ms}ms`);
    assert.equal(res.payload.status, "completed");
    assert.equal(res.payload.brief_state.job.status, "completed");
    assert.equal(mock.count("get_events", (x) => x.wait_s === 0 && x.job_id === "job-1"), 1);
  });
  const hooks = { plan_submit: (args) => (args.request_id === "unavailable" ? { ok: false, error_code: "WORLD_NOT_READY" } : undefined) };
  await withBridge({ hooks }, {}, async (bridge, mock) => {
    const rejected = await bridge.tool("unavailable", "plan_submit", { request_id: "unavailable", steps, wait_s: 10 });
    assert.deepEqual(rejected.payload, { ok: false, error_code: "WORLD_NOT_READY" });
    const invalid = await bridge.tool("invalid", "plan_submit", submit({ wait_s: "45" }));
    assert.equal(invalid.payload.error_code, "INVALID_PARAMS");
    assert.equal(mock.count("plan_submit", (x) => x.wait_s === "45"), 1, "invalid options reach the server unchanged");
    assert.equal(mock.count("get_events"), 0);
  });
});

test("a busy long poll is retried and resync_required is passed through", async () => {
  let busy = 1;
  const hooks = {
    get_events: (args) => {
      if (args.job_id && busy-- > 0) return { ok: true, cursor: args.after, events: [], long_poll_busy: true, retry_after_ms: 50 };
      return undefined;
    },
  };
  await withBridge({ completeAfterMs: 300, hooks }, {}, async (bridge, mock) => {
    const res = await bridge.tool("submit", "plan_submit", submit({ wait_s: 5 }));
    assert.equal(res.payload.status, "completed");
    assert.equal(res.payload.long_poll_busy, undefined);
    assert.equal(mock.count("get_events"), 2);
    assert.equal(mock.count("get_events", (x) => x.continuation === true && x.job_id === "job-1"), 2);
  });
  const resync = {
    get_events: (args, req, mock) => ({ ok: true, cursor: mock.seq, events: [], resync_required: true, earliest_seq: 9, brief_state: mock.brief(args.job_id) }),
  };
  await withBridge({ completeAfterMs: Infinity, hooks: resync }, {}, async (bridge) => {
    const res = await bridge.tool("submit", "plan_submit", submit({ wait_s: 5, after: 3 }));
    assert.equal(res.payload.resync_required, true);
    assert.equal(res.payload.earliest_seq, 9);
    assert.equal(res.payload.status, "running");
  });
});

test("all read-only tools bypass waiting plan_submit while write order stays preserved and session change blocks writes", async () => {
  const writeSeq = [];
  const hooks = {
    say: async (args) => {
      await sleep(args.text === "w1" ? 80 : 10);
      writeSeq.push(args.text);
      return { ok: true, text: args.text };
    },
    protection: async (args) => {
      if (args.action === "set_zone") {
        writeSeq.push("set_zone");
      }
      return { ok: true, action: args.action };
    },
  };
  await withBridge({ completeAfterMs: 600, hooks }, { GEMINI_OVO_BRIDGE_INLINE_WAIT: "1" }, async (bridge) => {
    const waiting = bridge.tool("submit", "plan_submit", submit({ wait_s: 5 }));
    await sleep(50);
    const [obs, pq, cs, protList] = await Promise.all([
      bridge.tool("obs", "observe", { scope: "self" }),
      bridge.tool("pq", "plan_query", { job_id: "job-1", detail: "summary" }),
      bridge.tool("cs", "companion_status", {}),
      bridge.tool("pl", "protection", { action: "list" }),
    ]);
    for (const r of [obs, pq, cs, protList]) {
      assert.equal(r.payload.ok, true);
      assert.ok(r.ms < 300, `read-only tool stalled behind waiting submit (${r.ms}ms)`);
    }
    await waiting;
  });

  await withBridge({ completeAfterMs: 500, hooks }, {}, async (bridge) => {
    const waiting = bridge.tool("submit", "plan_submit", submit({ wait_s: 5 }));
    await sleep(40);
    const [w1, w2, protWrite] = await Promise.all([
      bridge.tool("w1", "say", { text: "w1" }),
      bridge.tool("w2", "say", { text: "w2" }),
      bridge.tool("pw", "protection", { action: "set_zone", name: "safe" }),
    ]);
    assert.equal(w1.payload.ok, true);
    assert.equal(w2.payload.ok, true);
    assert.equal(protWrite.payload.ok, true);
    assert.deepEqual(writeSeq, ["w1", "w2", "set_zone"]);
    assert.ok(w1.ms < 300 && w2.ms < 350 && protWrite.ms < 350);
    await waiting;
  });

  // Session change (404 expiry) blocks subsequent writes while allowing read-only tools and companion_status recovery.
  let expireOnce = true;
  const expireHooks = {
    say: () => ({ ok: true }),
    observe: () => ({ ok: true, scope: "self" }),
  };
  const mock = await new MockForge({ hooks: expireHooks }).start();
  const origHandle = mock.handle.bind(mock);
  mock.handle = (req, res) => {
    if (req.method === "POST" && expireOnce && req.headers["mcp-session-id"]) {
      let raw = "";
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        const msg = JSON.parse(raw);
        if (msg.params?.name === "observe") {
          expireOnce = false;
          res.writeHead(404, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "session expired" } }));
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { structuredContent: { ok: true, tool: msg.params?.name }, content: [{ type: "text", text: JSON.stringify({ ok: true }) }], isError: false } }));
      });
      return;
    }
    origHandle(req, res);
  };
  const bridge = await startBridge(mock);
  try {
    const expired = await bridge.tool("exp", "observe", { scope: "self" });
    assert.ok(expired.rpc.error);
    const blockedWrite = await bridge.tool("blk", "say", { text: "nope" });
    assert.match(blockedWrite.rpc.error?.message ?? "", /Session changed/i);
    const status = await bridge.tool("cs2", "companion_status", {});
    assert.equal(status.payload.ok, true);
    const recoveredWrite = await bridge.tool("okw", "say", { text: "after" });
    assert.equal(recoveredWrite.payload.ok, true);
  } finally {
    await bridge.close();
    await mock.close();
  }
});

test("compact split waits preserve the requested projection and emit one JSON copy", async () => {
  await withBridge({ submitStatus: "completed" }, {}, async (bridge, mock) => {
    const { rpc } = await bridge.tool("compact", "plan_submit", submit({ wait_s: 1, compact: true }));
    assert.equal(mock.count("get_events", args => args.compact === true), 1);
    assert.equal(rpc.result.structuredContent, undefined);
    const payload = JSON.parse(rpc.result.content[0].text);
    assert.equal(payload.status, "completed");
    assert.equal(payload.brief_state.job.job_id, payload.job_id);
    assert.equal(mock.count("plan_submit"), 1);
  });
});

test("a new instruction cannot race ahead of a slow stop even when no unlock is required", async () => {
  let cancelFinished = false;
  const hooks = {
    stop: async () => { await sleep(150); cancelFinished = true; },
    plan_submit: () => cancelFinished ? undefined : { ok: false, error_code: "OVERTOOK_STOP" },
  };
  await withBridge({ hooks }, {}, async (bridge, mock) => {
    const stopped = bridge.tool("stop", "stop");
    const next = bridge.tool("fresh", "plan_submit", submit({ wait_s: 2 }));
    assert.equal((await stopped).payload.stopped, true);
    assert.equal((await next).payload.status, "completed");
    assert.equal(mock.count("plan_submit"), 1);
    assert.equal(mock.count("resume"), 0);
  });
});

test("one split submission asks for one scoped job baseline even after busy, without a follow-up query", async () => {
  let polls = 0;
  const hooks = {
    get_events: args => {
      if (++polls === 1) return { ok: true, cursor: 10, long_poll_busy: true, retry_after_ms: 10 };
      return { ok: true, cursor: 12, events: [{ type: "owner_chat", seq: 12 }],
        brief_state: { ...(args.want_delta && { mode: "full", snapshot_id: "s1" }),
          job: { job_id: args.job_id, status: "failed", plan_rev: 2, receipt_version: 7,
            step_input: { state: "unknown", step_id: "clicked" }, delivery: { received: 1, target: 2 } },
          inventory_counts: { "minecraft:stone": 3 } } };
    },
  };
  await withBridge({ hooks }, {}, async (bridge, mock) => {
    const { rpc } = await bridge.tool("first", "plan_submit", submit({
      compact: true, wait_s: 1, after: 10, want_delta: true, watch_items: ["minecraft:stone"],
    }));
    assert.deepEqual(mock.calls.map(c => c.name), ["plan_submit", "get_events", "get_events"]);
    assert.equal(mock.count("get_events", a => a.after === 10 && a.want_delta && a.job_id === "job-1"), 2);
    assert.equal(rpc.result.structuredContent, undefined);
    const result = JSON.parse(rpc.result.content[0].text);
    assert.equal(result.brief_state.snapshot_id, "s1");
    assert.equal(result.brief_state.job.step_input.state, "unknown");
    assert.equal(result.brief_state.job.delivery.received, 1);
    assert.equal(result.brief_state.job.plan_rev, 2);
    assert.equal(result.events[0].type, "owner_chat");
    assert.equal(result.cursor, 12);
    for (const key of ["job_id", "status", "plan_rev"]) assert.ok(!(key in result));
  });
});

test("an unrelated settlement cannot replace an accepted job, its cursor, or new messages", async () => {
  const hooks = { get_events: () => ({ ok: true, cursor: 9, events: [
    { type: "plan_completed", seq: 8, job_id: "other" }, { type: "owner_chat", seq: 9 },
  ], brief_state: { job: { job_id: "other", status: "completed", plan_rev: 8 } } }) };
  await withBridge({ hooks }, {}, async (bridge, mock) => {
    const { rpc } = await bridge.tool("first", "plan_submit", submit({ after: 7, wait_s: 1, compact: true }));
    const result = JSON.parse(rpc.result.content[0].text);
    assert.equal(result.job_id, "job-1");
    assert.equal(result.status, "queued");
    assert.equal(result.plan_rev, 1);
    assert.equal(result.wait_interrupted, true);
    assert.equal(result.brief_state?.job, undefined);
    assert.equal(result.cursor, 9);
    assert.deepEqual(result.events.map(e => e.seq), [8, 9]);
    assert.deepEqual(mock.calls.map(c => c.name), ["plan_submit", "get_events"]);
  });
});

test("old status after expiry cannot clear recovery or turn a disconnected stop into a sessionless write", async () => {
  const reading = Promise.withResolvers();
  const delayed = Promise.withResolvers();
  await withBridge({ hooks: {
    companion_status: async (_, req, mock) => {
      if (mock.count("companion_status") > 1) return { ok: true, world_id: "new" };
      reading.resolve();
      return delayed.promise;
    },
  } }, {}, async (bridge, mock) => {
    const old = bridge.tool("late", "companion_status");
    await reading.promise;
    const original = mock.handle.bind(mock);
    mock.handle = (req, res) => {
      mock.handle = original;
      req.resume();
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: "gone", error: { code: -32001, message: "Session expired" } }));
    };
    assert.ok((await bridge.tool("gone", "observe")).rpc.error);
    delayed.resolve({ ok: true, world_id: "old" });
    assert.match((await old).rpc.error?.message ?? "", /Session changed/i);
    assert.match((await bridge.tool("stale", "stop")).rpc.error?.message ?? "", /Session changed/i);
    assert.match((await bridge.tool("blocked", "say")).rpc.error?.message ?? "", /Session changed/i);
    assert.equal(mock.count("stop") + mock.count("say"), 0);
    assert.ok((await bridge.tool("recovered", "companion_status")).payload.ok);
    assert.ok((await bridge.tool("say", "say")).payload.ok);
  });
});

test("queued writes from the old connection cannot run after the new status succeeds", async () => {
  const started = Promise.withResolvers();
  const done = Promise.withResolvers();
  await withBridge({ hooks: { say: args => {
    if (args.text === "old") { started.resolve(); return done.promise; }
    return { ok: true };
  } } }, {}, async (bridge, mock) => {
    const first = bridge.tool("old", "say", { text: "old" });
    await started.promise;
    const queued = bridge.tool("queued", "say", { text: "queued" });
    const original = mock.handle.bind(mock);
    mock.handle = (req, res) => {
      mock.handle = original;
      req.resume();
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: "gone", error: { code: -32001, message: "Session expired" } }));
    };
    assert.ok((await bridge.tool("gone", "observe")).rpc.error);
    assert.ok((await bridge.tool("fresh", "companion_status")).payload.ok);
    done.resolve({ ok: true });
    assert.match((await first).rpc.error?.message ?? "", /Session changed/i);
    assert.match((await queued).rpc.error?.message ?? "", /Session changed/i);
    assert.equal(mock.count("say", args => args.text === "queued"), 0);
    assert.ok((await bridge.tool("new", "say", { text: "new" })).payload.ok);
  });
});
