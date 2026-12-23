// Zero-dependency offline replay & benchmark harness for Ticket #70 (Spec #61).
// Wires the REAL plugin/forge-mcp-bridge.mjs, tools/telemetry-recorder.mjs, and
// tools/host-usage-align.mjs against a loopback HTTP MCP mock modeled on
// LocalMcpEndpoint and ServerRuntime.dispatchPlanSubmit / dispatchGetEvents / buildMetricsMap.
//
// Scope boundary: this is an offline loopback simulation. It is NOT live Minecraft 1.20.1
// acceptance, does NOT measure Forge main-thread tick P95, and does NOT meter host model tokens.
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import { alignHostUsage, alignHostUsageFile } from "./host-usage-align.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const bridgePath = path.join(repoRoot, "plugin", "forge-mcp-bridge.mjs");
const recorderPath = path.join(__dirname, "telemetry-recorder.mjs");

const ATTENTION = new Set([
  "owner_chat", "companion_hurt", "companion_died", "plan_completed", "plan_paused",
  "plan_blocked", "plan_failed", "plan_stopped", "protection_changed",
]);
const OBSERVER_CLIENTS = new Set(["geminiovo-telemetry-recorder"]);
const READ_ONLY_TOOLS = new Set(["companion_status", "observe", "plan_query", "get_events"]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function summarize(values) {
  const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (nums.length === 0) return { n: 0, min: null, median: null, p95: null, max: null };
  const mid = Math.floor(nums.length / 2);
  const median = nums.length % 2 === 1 ? nums[mid] : Number(((nums[mid - 1] + nums[mid]) / 2).toFixed(3));
  const p95Idx = Math.min(nums.length - 1, Math.max(0, Math.ceil(nums.length * 0.95) - 1));
  const round = (x) => Number(x.toFixed(3));
  return {
    n: nums.length,
    min: round(nums[0]),
    median: round(median),
    p95: round(nums[p95Idx]),
    max: round(nums[nums.length - 1]),
  };
}

class MockForgeMcp {
  constructor(opts = {}) {
    this.token = opts.token || "offline-test-token-spec61";
    this.instanceId = opts.instanceId || "inst-spec61";
    this.worldId = opts.worldId || "world-spec61";
    this.completeAfterMs = Number.isFinite(opts.completeAfterMs) ? opts.completeAfterMs : 320;
    this.ownerName = opts.ownerName || "offline_owner";
    this.chatText = opts.chatText || "offline_chat";

    this.seq = 0;
    this.events = [];
    this.jobs = new Map();
    this.waiters = new Set();
    this.timers = new Set();
    this.observerSessions = new Set();
    this.agentToolCalls = 0;
    this.splitWaitContinuations = 0;
    this.recorderToolCalls = 0;
    this.observerWriteRejects = 0;
    this.modelWakeups = 0;
    this.lastStopLatencyMs = 0;
    this.lastStopLatencyTicks = 0;
    this.planSubmitCount = 0;
    this.planQueryCount = 0;
    this.tick = 100;
    this.server = http.createServer((req, res) => this.handle(req, res));
  }

  async start() {
    await new Promise((r) => this.server.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${this.server.address().port}/mcp`;
    return this;
  }

  async close() {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    for (const w of [...this.waiters]) w();
    this.server.closeAllConnections?.();
    await new Promise((r) => this.server.close(r));
  }

  later(ms, fn) {
    if (!Number.isFinite(ms)) return;
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    this.timers.add(t);
  }

  publish(type, fields = {}) {
    this.tick++;
    this.events.push({ seq: ++this.seq, type, tick: this.tick, ...fields });
    for (const w of [...this.waiters]) w();
  }

  ready(after, jobId) {
    return this.events.some((ev) => {
      if (ev.seq <= after) return false;
      if (ev.type === "delivery_updated" && ev.remaining === 0) return true;
      if (!ATTENTION.has(ev.type)) return false;
      if (!jobId) return true;
      return !ev.type.startsWith("plan_") || ev.type === "plan_stopped" || !ev.job_id || ev.job_id === jobId;
    });
  }

  async poll(after, waitS, jobId) {
    const clampedS = Math.min(Math.max(0, Number(waitS) || 0), 45);
    const deadline = Date.now() + clampedS * 1000;
    while (!this.ready(after, jobId) && Date.now() < deadline) {
      await new Promise((r) => {
        const done = () => {
          this.waiters.delete(done);
          clearTimeout(t);
          r();
        };
        const t = setTimeout(done, Math.max(1, deadline - Date.now()));
        this.waiters.add(done);
      });
    }
    const events = this.events.filter((ev) => ev.seq > after);
    return {
      ok: true,
      cursor: events.length ? events[events.length - 1].seq : Math.max(after, this.seq),
      events,
    };
  }

  brief(jobId) {
    const job = jobId ? this.jobs.get(jobId) : null;
    return {
      world_id: this.worldId,
      tick: this.tick,
      stopped: false,
      owner_name: this.ownerName,
      recent_chat: this.chatText,
      plan_rev: job?.plan_rev ?? 0,
      receipt_version: job?.receipt_version ?? 0,
      ...(job ? { job: { job_id: jobId, status: job.status, plan_rev: job.plan_rev } } : {}),
    };
  }

  buildMetrics() {
    return {
      tick_median_ms: null,
      tick_p95_ms: null,
      max_main_thread_stall_ms: null,
      stop_latency_ms: this.lastStopLatencyMs > 0 ? this.lastStopLatencyMs : null,
      stop_latency_ticks: this.lastStopLatencyMs > 0 ? this.lastStopLatencyTicks : null,
      memory_used_mb: 128.0,
      loaded_chunks_count: 16,
      physics_advance_count: this.tick,
      model_wakeups: this.modelWakeups,
      mcp_roundtrips: this.agentToolCalls,
      split_wait_http_calls: this.splitWaitContinuations,
      controller_http_requests: this.agentToolCalls + this.splitWaitContinuations,
      recorder_mcp_calls: this.recorderToolCalls,
      total_mcp_calls: this.agentToolCalls + this.recorderToolCalls,
      last_tick_intent_owner: "plan",
      lookahead: { attempts: 2, hits: 1, invalidations: 0, wasted_path_expansions: 0 },
      token_input: "unmeasured",
      token_output: "unmeasured",
      cache_read_tokens: "unmeasured",
      host_cost_usd: "unmeasured",
    };
  }

  buildReceipt(jobId) {
    const job = this.jobs.get(jobId);
    const hasDelivery = Boolean(job?.has_delivery);
    const delivered = hasDelivery ? job.delivered_count : 0;
    const pending = hasDelivery ? job.pending_unknown_count : 0;
    const target = hasDelivery ? 4 : 0;
    const remaining = Math.max(0, target - delivered);
    const rv = Math.max(1, job?.receipt_version ?? 1);
    return {
      ok: true,
      job_id: jobId,
      request_id: job?.request_id ?? "req-1",
      world_id: this.worldId,
      plan_rev: job?.plan_rev ?? 1,
      status: job?.status ?? "completed",
      pause_reason: job?.status === "stopped" ? "owner_stopped" : null,
      captured_at_tick: this.tick,
      receipt_version: rv,
      completed_steps: job?.status === "completed" ? 2 : 1,
      total_steps: 2,
      delivery: hasDelivery ? { target, received: delivered, remaining, pending } : null,
      harvest: {
        matched: 5,
        confirmed: 4,
        skipped: 1,
        remaining: 0,
        failed: 0,
        stop_reason: "completed",
        truncated: false,
      },
      receipt: {
        taken_count: hasDelivery ? 4 : 0,
        put_count: 0,
        dropped_count: hasDelivery ? 4 : 0,
        delivered_count: delivered,
        pending_unknown_count: pending,
        deficit_count: 0,
        effects: delivered > 0 ? "confirmed" : "none",
        operations: hasDelivery ? [
          {
            kind: "delivery",
            effects: delivered > 0 ? "confirmed" : "unknown",
            evidence_source: "entity_pickup_uuid",
            late_evidence_applied: rv >= 2,
            taken_count: 4,
            put_count: 0,
            dropped_count: 4,
            delivered_count: delivered,
            pending_unknown_count: pending,
            deficit_count: 0,
            issued_at_tick: 100,
            settled_at_tick: this.tick,
          },
        ] : [],
      },
      decision_trace: { kotlin_decision_count: 3 },
      metrics: { task_duration_ms: this.completeAfterMs },
    };
  }

  emitDeliveryUpdate(jobId, added) {
    const job = this.jobs.get(jobId);
    if (!job) return;
    job.has_delivery = true;
    job.delivered_count = Math.min(4, (job.delivered_count ?? 0) + added);
    job.pending_unknown_count = Math.max(0, 4 - job.delivered_count);
    job.receipt_version = (job.receipt_version ?? 0) + 1;
    this.publish("delivery_updated", {
      job_id: jobId,
      target: 4,
      received: job.delivered_count,
      remaining: Math.max(0, 4 - job.delivered_count),
      pending: job.pending_unknown_count,
      receipt_version: job.receipt_version,
    });
    if (job.receipt_version >= 2) {
      this.publish("late_evidence", {
        job_id: jobId,
        receipt_version: job.receipt_version,
      });
    }
  }

  async dispatchTool(name, args, isObserver) {
    let isContinuation = false;
    if (name === "get_events" && args.continuation !== undefined && args.continuation !== null) {
      if (typeof args.continuation !== "boolean") {
        return { ok: false, error_code: "INVALID_PARAMS", message: "continuation must be a boolean" };
      }
      const wm = typeof args.wait_mode === "string" ? args.wait_mode : "immediate";
      const validJobId = typeof args.job_id === "string" && args.job_id.trim().length > 0;
      if (args.continuation === true && (wm.toLowerCase() !== "attention" || !validJobId)) {
        return { ok: false, error_code: "INVALID_PARAMS", message: "continuation requires wait_mode='attention' and a non-empty job_id" };
      }
      isContinuation = args.continuation === true && !isObserver;
    }
    if (isObserver) this.recorderToolCalls++;
    else if (isContinuation) this.splitWaitContinuations++;
    else this.agentToolCalls++;

    switch (name) {
      case "plan_submit": {
        const waitS = args.wait_s;
        if (waitS !== undefined && (typeof waitS !== "number" || !Number.isFinite(waitS) || waitS < 0 || waitS > 45)) {
          return { ok: false, error_code: "INVALID_PARAMS", message: "wait_s must be a number from 0 to 45" };
        }
        this.planSubmitCount++;
        if (!isObserver) this.modelWakeups++;
        const startCursor = typeof args.after === "number" ? args.after : this.seq;
        const jobId = `job-${this.jobs.size + 1}`;
        const submittedAt = performance.now();
        const job = {
          request_id: args.request_id || `req-${this.jobs.size + 1}`,
          status: "running",
          plan_rev: 1,
          submitted_at: submittedAt,
          first_action_at: null,
          has_delivery: false,
          delivered_count: 0,
          pending_unknown_count: 0,
          receipt_version: 0,
        };
        this.jobs.set(jobId, job);
        job.first_action_at = performance.now();
        this.publish("plan_queued", { job_id: jobId });
        const customWaitMs = args.steps?.[0]?.type === "wait" && Number.isFinite(args.steps[0].ticks)
          ? args.steps[0].ticks * 50
          : this.completeAfterMs;
        if (customWaitMs < 60_000) {
          this.later(customWaitMs, () => {
            if (job.status !== "running") return;
            job.status = "completed";
            job.has_delivery = true;
            job.delivered_count = Math.max(job.delivered_count, 1);
            job.pending_unknown_count = Math.max(0, 4 - job.delivered_count);
            job.receipt_version = Math.max(1, job.receipt_version);
            this.publish("plan_completed", { job_id: jobId, status: "completed", plan_rev: job.plan_rev });
          });
        }
        const accepted = {
          ok: true,
          job_id: jobId,
          status: "queued",
          plan_rev: 1,
          request_id: job.request_id,
          queued_reason: "behind_active",
        };
        if (!waitS) {
          return args.report_cursor === true ? { ...accepted, submit_cursor: startCursor } : accepted;
        }
        const polled = await this.poll(startCursor, waitS, jobId);
        const out = {
          ...accepted,
          ...polled,
          status: job.status,
          plan_rev: job.plan_rev,
          brief_state: this.brief(jobId),
        };
        delete out.queued_reason;
        return out;
      }
      case "get_events": {
        const waitMode = typeof args.wait_mode === "string" ? args.wait_mode : "immediate";
        const scopedJobId = waitMode === "attention" ? args.job_id : undefined;
        const polled = await this.poll(args.after ?? 0, args.wait_s ?? 0, scopedJobId);
        if (!isObserver && !isContinuation && waitMode === "attention" && polled.events.length > 0) {
          this.modelWakeups++;
        }
        if (args.brief_state) polled.brief_state = this.brief(scopedJobId);
        return polled;
      }
      case "plan_query": {
        this.planQueryCount++;
        return this.buildReceipt(args.job_id || [...this.jobs.keys()].at(-1) || "job-1");
      }
      case "plan_modify": {
        const job = this.jobs.get(args.job_id);
        if (!job) return { ok: false, error_code: "UNKNOWN_JOB" };
        job.plan_rev++;
        return { ok: true, job_id: args.job_id, plan_rev: job.plan_rev };
      }
      case "observe":
        return { ok: true, scope: args.scope || "self", owner_name: this.ownerName, inventory_summary: "redacted" };
      case "say":
        return { ok: true, spoken: true, text: this.chatText };
      case "companion_status":
        return {
          ok: true,
          owner_bound: true,
          companion_present: true,
          stopped: false,
          active_job_id: [...this.jobs.entries()].find(([, j]) => j.status === "running")?.[0] ?? null,
          metrics: this.buildMetrics(),
        };
      case "stop": {
        const t0 = performance.now();
        for (const [id, job] of this.jobs) {
          if (job.status === "running") {
            job.status = "stopped";
            this.publish("plan_stopped", {
              job_id: id,
              stop_latency_ms: Math.max(0.05, Number((performance.now() - t0).toFixed(3))),
              stop_latency_ticks: 0,
            });
          }
        }
        this.lastStopLatencyMs = Math.max(0.05, Number((performance.now() - t0).toFixed(3)));
        this.lastStopLatencyTicks = 0;
        return { ok: true, stopped: true, stop_latency_ms: this.lastStopLatencyMs };
      }
      default:
        return { ok: true, tool: name };
    }
  }

  sendJson(res, status, body, extraHeaders = {}) {
    res.writeHead(status, { "Content-Type": "application/json", ...extraHeaders });
    res.end(JSON.stringify(body));
  }

  handle(req, res) {
    if (req.headers.authorization !== `Bearer ${this.token}`) {
      return this.sendJson(res, 401, { ok: false, error_code: "UNAUTHORIZED" });
    }
    if (req.method === "DELETE") {
      const sid = req.headers["mcp-session-id"];
      if (sid) this.observerSessions.delete(sid);
      res.writeHead(204);
      return res.end();
    }
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", async () => {
      if (!raw.trim()) {
        res.writeHead(204);
        return res.end();
      }
      const msg = JSON.parse(raw);
      if (msg.method === "initialize") {
        const clientName = String(msg.params?.clientInfo?.name ?? "").trim().toLowerCase();
        const isObserver = OBSERVER_CLIENTS.has(clientName);
        const sid = `${isObserver ? "obs" : "ctl"}-${Math.random().toString(16).slice(2, 10)}`;
        if (isObserver) this.observerSessions.add(sid);
        return this.sendJson(res, 200, {
          jsonrpc: "2.0",
          id: msg.id,
          result: { protocolVersion: "2025-11-25", capabilities: {} },
        }, { "MCP-Session-Id": sid });
      }
      if (msg.id === undefined) {
        res.writeHead(202);
        return res.end();
      }
      const sid = req.headers["mcp-session-id"];
      const isObserver = Boolean(sid && this.observerSessions.has(sid));
      const toolName = msg.params?.name;
      if (isObserver && !READ_ONLY_TOOLS.has(toolName)) {
        this.observerWriteRejects++;
        const payload = { ok: false, error_code: "OBSERVER_READ_ONLY", message: "Observer session is read-only" };
        return this.sendJson(res, 403, {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            structuredContent: payload,
            content: [{ type: "text", text: JSON.stringify(payload) }],
            isError: true,
          },
        });
      }
      const payload = await this.dispatchTool(toolName, msg.params?.arguments ?? {}, isObserver);
      return this.sendJson(res, 200, {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          structuredContent: payload,
          content: [{ type: "text", text: JSON.stringify(payload) }],
          isError: payload.ok === false,
        },
      });
    });
  }
}

async function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve, reject) => {
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, 15000);
    child.once("exit", () => {
      clearTimeout(timeout);
      if (timedOut) reject(new Error("child_shutdown_timeout"));
      else resolve();
    });
  });
}

async function startBridge(homeDir, env = {}) {
  const child = spawn(process.execPath, [bridgePath], {
    env: { ...process.env, GEMINI_OVO_FORGE_HOME: homeDir, GEMINI_OVO_BRIDGE_INLINE_WAIT: "", ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map();
  const failPending = () => {
    for (const waiter of pending.values()) waiter.reject(new Error("bridge_exited_before_reply"));
    pending.clear();
  };
  child.once("exit", failPending);
  child.once("error", failPending);
  child.stdin.on("error", failPending);
  child.stderr.resume();
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    const msg = JSON.parse(line);
    pending.get(msg.id)?.resolve(msg);
  });
  const request = (id, method, params) => new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) return reject(new Error("bridge_already_exited"));
    const sentAt = performance.now();
    const timeout = setTimeout(() => {
      pending.delete(id);
      child.kill("SIGKILL");
      reject(new Error("bridge_response_timeout_" + id));
    }, 15000);
    pending.set(id, {
      reject(error) { clearTimeout(timeout); reject(error); },
      resolve(rpc) {
        clearTimeout(timeout);
        pending.delete(id);
        resolve({ rpc, payload: rpc.result?.structuredContent, ms: Number((performance.now() - sentAt).toFixed(3)) });
      },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  await request("init", "initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "agent-host", version: "1.0.0" },
  });
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  return {
    tool: (id, name, args = {}) => request(id, "tools/call", { name, arguments: args }),
    async close() {
      child.stdin.end();
      await waitForExit(child);
    },
  };
}

async function startRecorder(homeDir, outDir) {
  const child = spawn(process.execPath, [
    recorderPath,
    "--quiet",
    "--out", outDir,
    "--interval", "500",
    "--watch",
    "--wait-timeout", "3",
  ], {
    env: { ...process.env, GEMINI_OVO_FORGE_HOME: homeDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logFile = path.join(outDir, "recorder.log");
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (fs.existsSync(logFile) && fs.readFileSync(logFile, "utf8").includes("first_sample")) {
      return child;
    }
    await sleep(40);
  }
  child.kill("SIGKILL");
  throw new Error("recorder_first_sample_timeout");
}

async function waitForFile(dir, suffix, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const match = fs.readdirSync(dir).find((f) => f.endsWith(suffix));
    if (match) return path.join(dir, match);
    await sleep(40);
  }
  throw new Error(`timeout_waiting_for_${suffix}`);
}

async function probeObserverWriteRejected(url, token) {
  const initRes = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 9001,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "geminiovo-telemetry-recorder", version: "1.1.0" } },
    }),
  });
  const sid = initRes.headers.get("mcp-session-id");
  const writeRes = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "MCP-Session-Id": sid },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 9002,
      method: "tools/call",
      params: { name: "plan_submit", arguments: { request_id: "obs-bad", steps: [] } },
    }),
  });
  const body = await writeRes.json();
  await fetch(url, { method: "DELETE", headers: { Authorization: `Bearer ${token}`, "MCP-Session-Id": sid } });
  return writeRes.status === 403 && body?.result?.structuredContent?.error_code === "OBSERVER_READ_ONLY";
}

function writeEndpointFile(homeDir, mock) {
  fs.writeFileSync(path.join(homeDir, "runtime-endpoint.json"), JSON.stringify({
    url: mock.url,
    token: mock.token,
    instance_id: mock.instanceId,
    world_id: mock.worldId,
    mod_version: "0.1.1",
    forge_version: "47.4.0",
    kotlin_version: "1.9.25",
  }));
}

async function runSingleVariant(variant, opts) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spec61-run-"));
  const homeDir = path.join(tmpDir, "home");
  const outDir = path.join(tmpDir, "telemetry");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });

  const mock = new MockForgeMcp({
    token: opts.canaryToken,
    ownerName: opts.canaryOwner,
    chatText: opts.canaryChat,
    completeAfterMs: opts.completeAfterMs,
  });
  let bridge = null;
  let recorder = null;
  try {
    await mock.start();
    writeEndpointFile(homeDir, mock);
    const withRecorder = variant === "combined_split_wait_with_recorder";
    const env = variant === "baseline_serialized" ? { GEMINI_OVO_BRIDGE_INLINE_WAIT: "1" } : {};
    if (withRecorder) recorder = await startRecorder(homeDir, outDir);
    bridge = await startBridge(homeDir, env);

    const submitArgs = {
      request_id: `req-${variant}`,
      steps: [
        { id: "m1", type: "move_to", pos: { x: 1, y: 64, z: 0 }, sneak: true },
        { id: "p1", type: "place_block", pos: { x: 2, y: 63, z: 0 }, sneak: true },
      ],
    };

    let clientToolCalls = 0;
    let roundTripsToOutcome = 0;
    const callTool = (id, name, args) => {
      clientToolCalls++;
      return bridge.tool(id, name, args);
    };
    const submitSentAt = performance.now();
    let mainWaitPromise;
    if (variant === "proto_separate_wait") {
      mainWaitPromise = (async () => {
        roundTripsToOutcome++;
        const acc = await callTool("submit", "plan_submit", { ...submitArgs, wait_s: 0, after: 0 });
        roundTripsToOutcome++;
        return callTool("wait", "get_events", {
          after: 0,
          wait_s: 5,
          wait_mode: "attention",
          summary: true,
          brief_state: true,
          job_id: acc.payload.job_id,
        });
      })();
    } else {
      roundTripsToOutcome = 1;
      mainWaitPromise = callTool("submit", "plan_submit", { ...submitArgs, wait_s: 5, after: 0 });
    }

    await sleep(50);
    const [say, observe, modify, outcome] = await Promise.all([
      callTool("say", "say", { text: opts.canaryChat }),
      callTool("observe", "observe", { scope: "self" }),
      callTool("modify", "plan_modify", {
        job_id: "job-1",
        expected_rev: 1,
        tail_steps: [{ id: "tail", type: "look_at", pos: { x: 3, y: 64, z: 0 } }],
      }),
      mainWaitPromise,
    ]);
    const job1 = mock.jobs.get("job-1");
    const firstActionLatencyMs = job1?.first_action_at
      ? Math.max(0, Number((job1.first_action_at - submitSentAt).toFixed(3)))
      : 0;
    const stopRes = await callTool("stop", "stop", { reason: "benchmark_stop" });

    const completedOk = (
      outcome.payload?.status === "completed"
      || outcome.payload?.brief_state?.job?.status === "completed"
    ) && say.payload?.ok === true
      && observe.payload?.ok === true
      && modify.payload?.ok === true
      && stopRes.payload?.stopped === true;

    let recorderSummary = null;
    if (withRecorder) {
      const qDeadline = Date.now() + 2500;
      while (Date.now() < qDeadline && mock.planQueryCount < 1) await sleep(40);
      fs.rmSync(path.join(homeDir, "runtime-endpoint.json"), { force: true });
      await waitForExit(recorder);
      const summaryFile = await waitForFile(outDir, ".summary.json");
      recorderSummary = JSON.parse(fs.readFileSync(summaryFile, "utf8"));
      recorder = null;
    }

    const extraDeadGapMs = Math.max(0, Number((Math.max(say.ms, modify.ms) - observe.ms).toFixed(3)));
    return {
      ok: completedOk,
      first_action_latency_ms: firstActionLatencyMs,
      necessary_cooldown_ms: opts.completeAfterMs,
      extra_dead_gap_ms: extraDeadGapMs,
      stop_latency_ms: Number((mock.lastStopLatencyMs || stopRes.ms).toFixed(3)),
      say_latency_ms: say.ms,
      modify_latency_ms: modify.ms,
      observe_latency_ms: observe.ms,
      agent_mcp_roundtrips: clientToolCalls,
      round_trips_to_outcome: roundTripsToOutcome,
      server_controller_http_calls: mock.agentToolCalls,
      server_split_wait_http_calls: mock.splitWaitContinuations,
      server_controller_http_requests: mock.agentToolCalls + mock.splitWaitContinuations,
      recorder_own_mcp_calls: mock.recorderToolCalls,
      model_wakeups: mock.modelWakeups,
      recorder_summary: recorderSummary,
    };
  } finally {
    if (recorder && recorder.exitCode === null) {
      recorder.kill("SIGKILL");
      await waitForExit(recorder);
    }
    if (bridge) await bridge.close();
    await mock.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runCombinedChainVerification(opts) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spec61-chain-"));
  const homeDir = path.join(tmpDir, "home");
  const outDir = path.join(tmpDir, "telemetry");
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });

  const mock = new MockForgeMcp({
    token: opts.canaryToken,
    ownerName: opts.canaryOwner,
    chatText: opts.canaryChat,
    completeAfterMs: opts.completeAfterMs,
  });
  let restarted = null;
  let bridge = null;
  let recorder = null;
  try {
    await mock.start();
    writeEndpointFile(homeDir, mock);
    recorder = await startRecorder(homeDir, outDir);
    bridge = await startBridge(homeDir);

    // 1. Observer write/stop blocked with 403 OBSERVER_READ_ONLY
    const observerWriteBlocked = await probeObserverWriteRejected(mock.url, mock.token);

    // 2. Active long wait interleaved with observe, say, plan_modify via real bridge
    const waitPlan = bridge.tool("chain-wait", "plan_submit", {
      request_id: "req-chain-1",
      steps: [{ id: "w1", type: "wait", wake_on: "block_changed", pos: { x: 2, y: 64, z: 0 }, radius: 1, ticks: 8 }],
      wait_s: 5,
      after: 0,
    });
    await sleep(50);
    const [obs, say, mod] = await Promise.all([
      bridge.tool("chain-obs", "observe", { scope: "self" }),
      bridge.tool("chain-say", "say", { text: opts.canaryChat }),
      bridge.tool("chain-mod", "plan_modify", {
        job_id: "job-1",
        expected_rev: 1,
        tail_steps: [{ id: "deliver", type: "drop_item" }],
      }),
    ]);
    const waitRes = await waitPlan;
    const concurrentOk = obs.ms < 300 && say.ms < 300 && mod.ms < 300 && waitRes.payload?.plan_rev === 2;

    // 3. Late delivery updates the SAME job after completion
    mock.emitDeliveryUpdate("job-1", 2);
    const deliveredAfterLate = mock.jobs.get("job-1").delivered_count;

    // 4. Stop during a second long wait answers immediately without resubmitting
    const pendingLong = bridge.tool("chain-long", "plan_submit", {
      request_id: "req-chain-2",
      steps: [{ id: "w2", type: "wait", wake_on: "block_present", pos: { x: 2, y: 64, z: 0 }, radius: 1, ticks: 2000 }],
      wait_s: 10,
      after: mock.seq,
    });
    await sleep(80);
    const stopRes = await bridge.tool("chain-stop", "stop", { reason: "chain_owner_stop" });
    const longAfterStop = await pendingLong;
    const stopDuringWaitOk = stopRes.ms < 300
      && longAfterStop.ms < 2000
      && longAfterStop.payload?.status === "stopped";

    // Allow recorder to capture late delivery & stop receipts
    await sleep(900);
    fs.rmSync(path.join(homeDir, "runtime-endpoint.json"), { force: true });
    await waitForExit(recorder);
    const summaryPath = await waitForFile(outDir, ".summary.json");
    const summary = JSON.parse(fs.readFileSync(summaryPath, "utf8"));
    const ndjsonRaw = fs.readFileSync(path.join(outDir, summary.ndjson_file), "utf8");
    const logRaw = fs.readFileSync(path.join(outDir, "recorder.log"), "utf8");
    recorder = null;

    // Align with host-usage-align.mjs (empty records => strictly unmeasured)
    const aligned = alignHostUsage({ records: [], sessionSummary: summary });
    const alignedUnmeasured = aligned.host_usage.totals.input_tokens === "unmeasured"
      && aligned.host_usage.totals.cache_read_tokens === "unmeasured"
      && aligned.host_usage.totals.output_tokens === "unmeasured"
      && aligned.host_usage.totals.cost_usd === "unmeasured";

    // Verify zero canary leakage in recorder files
    const combinedRecText = JSON.stringify(summary) + "\n" + ndjsonRaw + "\n" + logRaw;
    const recorderZeroLeak = !combinedRecText.includes(opts.canaryToken)
      && !combinedRecText.includes("127.0.0.1")
      && !combinedRecText.includes(opts.canaryOwner)
      && !combinedRecText.includes(opts.canaryChat);

    // 5. A fresh instance admits a new request without recovering previous jobs
    restarted = new MockForgeMcp({ token: opts.canaryToken });
    await restarted.start();
    const restartedRes = await fetch(restarted.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${opts.canaryToken}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "agent-host", version: "1.0.0" } },
      }),
    });
    const sid = restartedRes.headers.get("mcp-session-id");
    const freshSubmit = await fetch(restarted.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${opts.canaryToken}`, "MCP-Session-Id": sid },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "plan_submit", arguments: { request_id: "after-restart", steps: [{ id: "s1", type: "say", text: "nope" }] } },
      }),
    });
    const freshBody = await freshSubmit.json();
    const freshPayload = freshBody?.result?.structuredContent;

    return {
      observer_write_blocked_403: observerWriteBlocked,
      concurrent_ops_during_wait: concurrentOk,
      stop_answered_during_wait: stopDuringWaitOk,
      late_delivery_updated_same_job: summary.total_delivered === deliveredAfterLate && deliveredAfterLate === 3,
      late_delivery_received: summary.total_delivered,
      restart_only_has_new_job: restarted.jobs.size === 1 && restarted.jobs.has(freshPayload?.job_id),
      restart_accepted_plan_submit: freshPayload?.ok === true && restarted.planSubmitCount === 1,
      recorder_mcp_source: summary.mcp_roundtrip_source,
      recorder_host_tokens_unmeasured: summary.token_input === "unmeasured"
        && summary.token_output === "unmeasured"
        && summary.cache_read_tokens === "unmeasured"
        && summary.host_cost_usd === "unmeasured",
      aligned_usage_tokens_unmeasured: alignedUnmeasured,
      recorder_zero_private_leak: recorderZeroLeak,
      last_summary_for_alignment: summary,
    };
  } finally {
    if (recorder && recorder.exitCode === null) {
      recorder.kill("SIGKILL");
      await waitForExit(recorder);
    }
    if (bridge) await bridge.close();
    await mock.close();
    if (restarted) await restarted.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function aggregatePhase(runs) {
  const successes = runs.filter((r) => r.ok).length;
  const failures = runs.length - successes;
  return {
    sample_size: runs.length,
    successes,
    failures,
    denominator: `${successes}/${runs.length}`,
    first_action_latency_ms: summarize(runs.map((r) => r.first_action_latency_ms)),
    necessary_cooldown_ms: summarize(runs.map((r) => r.necessary_cooldown_ms)),
    extra_dead_gap_ms: summarize(runs.map((r) => r.extra_dead_gap_ms)),
    stop_latency_ms: summarize(runs.map((r) => r.stop_latency_ms)),
    main_thread_tick_ms: "unmeasured",
    say_latency_ms: summarize(runs.map((r) => r.say_latency_ms)),
    modify_latency_ms: summarize(runs.map((r) => r.modify_latency_ms)),
    observe_latency_ms: summarize(runs.map((r) => r.observe_latency_ms)),
    agent_mcp_roundtrips: summarize(runs.map((r) => r.agent_mcp_roundtrips)),
    round_trips_to_outcome: summarize(runs.map((r) => r.round_trips_to_outcome)),
    server_controller_http_calls: summarize(runs.map((r) => r.server_controller_http_calls)),
    server_split_wait_http_calls: summarize(runs.map((r) => r.server_split_wait_http_calls)),
    server_controller_http_requests: summarize(runs.map((r) => r.server_controller_http_requests)),
    recorder_own_mcp_calls: summarize(runs.map((r) => r.recorder_own_mcp_calls)),
    model_wakeups: summarize(runs.map((r) => r.model_wakeups)),
    host_usage: {
      token_input: "unmeasured",
      token_output: "unmeasured",
      cache_read_tokens: "unmeasured",
      cost_usd: "unmeasured",
    },
  };
}

export async function runSpec61ReplayBenchmark(options = {}) {
  const warmRepeats = Number.isInteger(options.warmRepeats) && options.warmRepeats >= 1 ? options.warmRepeats : 2;
  const completeAfterMs = Number.isFinite(options.completeAfterMs) && options.completeAfterMs >= 100
    ? options.completeAfterMs
    : 320;
  const opts = {
    warmRepeats,
    completeAfterMs,
    canaryToken: options.canaryToken || "offline-test-token-spec61",
    canaryOwner: options.canaryOwner || "offline_owner",
    canaryChat: options.canaryChat || "offline_chat",
    usagePath: options.usagePath || null,
  };

  const variants = [
    "baseline_serialized",
    "proto_separate_wait",
    "proto_split_wait_no_recorder",
    "combined_split_wait_with_recorder",
  ];
  const coldRuns = Object.fromEntries(variants.map((v) => [v, []]));
  const warmRuns = Object.fromEntries(variants.map((v) => [v, []]));
  const runOrder = [];

  // Cold-start round (1 sample per variant, strictly separated from warm repeats)
  for (const v of variants) {
    runOrder.push(v);
    coldRuns[v].push(await runSingleVariant(v, opts));
  }

  // Alternating warm-repeat rounds (rotate order every round to cancel drift)
  for (let round = 0; round < opts.warmRepeats; round++) {
    const order = round % 2 === 0
      ? [...variants.slice(round % variants.length), ...variants.slice(0, round % variants.length)].reverse()
      : [...variants.slice((round + 1) % variants.length), ...variants.slice(0, (round + 1) % variants.length)];
    for (const v of order) {
      runOrder.push(v);
      warmRuns[v].push(await runSingleVariant(v, opts));
    }
  }

  const chain = await runCombinedChainVerification(opts);
  const { last_summary_for_alignment: lastSummary, ...publicChain } = chain;

  let suppliedHostUsage = null;
  if (opts.usagePath) {
    const aligned = alignHostUsageFile({ usagePath: opts.usagePath });
    suppliedHostUsage = aligned.host_usage;
  } else {
    void alignHostUsage({ records: [], sessionSummary: lastSummary });
  }

  return {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    verification_scope: "offline_loopback_simulation",
    live_minecraft_acceptance: "pending_live_1_20_1_spectator_and_replay",
    challenge_target_1pct: {
      target_ratio: 0.01,
      status: "unmeasured (awaiting host-metered live run)",
      achieved_ratio: null,
      note: "Forge and this loopback harness do not meter host LLM tokens or cost_usd; do not extrapolate from bytes, events, or roundtrips.",
    },
    design: {
      cold_runs_per_variant: 1,
      warm_repeats_per_variant: opts.warmRepeats,
      complete_after_ms: opts.completeAfterMs,
      alternating_order: true,
      run_order: runOrder,
    },
    variants: Object.fromEntries(variants.map((v) => [v, {
      cold_start: aggregatePhase(coldRuns[v]),
      warm_repeat: aggregatePhase(warmRuns[v]),
    }])),
    combined_chain_checks: publicChain,
    supplied_host_usage: suppliedHostUsage,
  };
}

function parseCliArgs(argv) {
  const opts = { warmRepeats: 2, completeAfterMs: 320, usagePath: null, outPath: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--warm-repeats" && i + 1 < argv.length) opts.warmRepeats = Number(argv[++i]);
    else if (arg === "--complete-ms" && i + 1 < argv.length) opts.completeAfterMs = Number(argv[++i]);
    else if (arg === "--usage" && i + 1 < argv.length) opts.usagePath = argv[++i];
    else if (arg === "--out" && i + 1 < argv.length) opts.outPath = argv[++i];
    else throw new Error("invalid_argument");
  }
  if (!Number.isInteger(opts.warmRepeats) || opts.warmRepeats < 1) throw new Error("invalid_warm_repeats");
  if (!Number.isFinite(opts.completeAfterMs) || opts.completeAfterMs < 100) throw new Error("invalid_complete_ms");
  return opts;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const report = await runSpec61ReplayBenchmark(opts);
    const json = JSON.stringify(report, null, 2) + "\n";
    if (opts.outPath) {
      const target = path.resolve(opts.outPath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target + ".tmp", json, "utf8");
      fs.renameSync(target + ".tmp", target);
    } else {
      process.stdout.write(json);
    }
  } catch (err) {
    const code = typeof err?.message === "string" && /^[a-z0-9_]+$/.test(err.message) ? err.message : "benchmark_failed";
    process.stderr.write(`error=${code}\n`);
    process.exitCode = 1;
  }
}
