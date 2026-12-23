import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

// Run directly for a single world. The Windows launcher uses --watch, which waits up to
// 30 minutes for the next world. --wait-timeout is in seconds, --interval in milliseconds.
// GEMINI_OVO_FORGE_HOME selects the endpoint directory. --out overrides GEMINI_OVO_TELEMETRY_DIR.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const homeDir = process.env.GEMINI_OVO_FORGE_HOME?.trim() || path.join(os.homedir(), ".gemini-ovo-forge");
const endpointPath = path.join(homeDir, "runtime-endpoint.json");
const tokenPaths = [path.join(homeDir, "mcp-token"), path.join(homeDir, "token")];

function parseArgs(argv) {
  const opts = {
    outDir: process.env.GEMINI_OVO_TELEMETRY_DIR?.trim() || path.join(repoRoot, "logs", "telemetry"),
    intervalMs: 2000,
    usagePath: null, overlapMode: null,
    waitTimeoutSec: null,
    quiet: false,
    watch: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out" && i + 1 < argv.length) opts.outDir = path.resolve(argv[++i]);
    else if (arg === "--interval" && i + 1 < argv.length) opts.intervalMs = Math.max(500, Number(argv[++i]) || 2000);
    else if (arg === "--wait-timeout" && i + 1 < argv.length) opts.waitTimeoutSec = Math.max(0, Number(argv[++i]) || 0);
    else if (arg === "--usage" && i + 1 < argv.length) opts.usagePath = path.resolve(argv[++i]);
    else if (arg === "--overlap" && i + 1 < argv.length) opts.overlapMode = argv[++i];
    else if (arg === "--quiet") opts.quiet = true;
    else if (arg === "--watch") opts.watch = true;
  }
  if (opts.usagePath && opts.watch) throw Error("--usage requires a single world, omit --watch");
  if (opts.waitTimeoutSec === null) {
    const idle = Number(process.env.GEMINI_OVO_TELEMETRY_IDLE_SECONDS);
    opts.waitTimeoutSec = opts.watch ? (Number.isFinite(idle) && idle > 0 ? idle : 1800) : 0;
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
// Keep the standalone recorder portable when host metering has not been requested.
const alignHostUsageFile = opts.usagePath ? (await import("./host-usage-align.mjs")).alignHostUsageFile : null;
// Diagnostics contain only local state names and error codes. Never log a URL, token, or RPC body.
function log(message, error = false) {
  const line = `${new Date().toISOString()} pid=${process.pid} ${message}\n`;
  const file = error ? "recorder-error.log" : "recorder.log";
  try {
    fs.appendFileSync(path.join(opts.outDir, file), line, "utf8");
  } catch {
    process.stderr.write(line);
    return;
  }
  if (!opts.quiet) (error ? process.stderr : process.stdout).write(line);
}

const TRANSIENT_FS_CODES = new Set(["EBUSY", "EPERM", "EACCES", "EAGAIN"]);

function fault(code) {
  return Object.assign(new Error(code), { code });
}

function transientFault(code) {
  return Object.assign(new Error(code), { code, transientEndpoint: true });
}

function errorCode(error) {
  for (const candidate of [error?.cause?.code, error?.code, error?.name]) {
    if (typeof candidate === "string" && /^[a-zA-Z0-9_]+$/.test(candidate)) return candidate;
  }
  return "unknown_error";
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

const lockPath = path.join(opts.outDir, ".recorder.pid");
let ownsLock = false;

function acquireLock() {
  fs.mkdirSync(opts.outDir, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lockPath, `${process.pid}\n`, { flag: "wx" });
      ownsLock = true;
      return true;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      try {
        const pid = Number(fs.readFileSync(lockPath, "utf8").trim());
        if (isPidAlive(pid) || (!pid && Date.now() - fs.statSync(lockPath).mtimeMs < 10000)) {
          // A fresh launcher run may arrive just before the previous idle watcher expires.
          if (opts.watch && pid) {
            try {
              const now = new Date();
              fs.utimesSync(lockPath, now, now);
            } catch { /* best-effort keepalive */ }
          }
          log("already_running");
          return false;
        }
        fs.unlinkSync(lockPath);
      } catch (race) {
        if (race.code === "ENOENT") continue;
        if (TRANSIENT_FS_CODES.has(race.code)) {
          log("already_running");
          return false;
        }
        throw race;
      }
    }
  }
  return false;
}

function releaseLock() {
  if (!ownsLock) return;
  try {
    if (fs.existsSync(lockPath) && Number(fs.readFileSync(lockPath, "utf8").trim()) === process.pid) {
      fs.unlinkSync(lockPath);
    }
  } catch { /* ignore cleanup race */ }
  ownsLock = false;
}

function readEndpoint() {
  let raw;
  try {
    raw = fs.readFileSync(endpointPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    if (TRANSIENT_FS_CODES.has(error.code)) throw transientFault(error.code);
    throw error;
  }
  let ep;
  try {
    ep = JSON.parse(raw);
  } catch (error) {
    throw error instanceof SyntaxError ? transientFault("invalid_endpoint") : error;
  }
  if (!ep || typeof ep !== "object" || Array.isArray(ep)) throw fault("invalid_endpoint");
  const url = typeof ep.url === "string" ? ep.url.trim() : "";
  const match = /^http:\/\/(?:127\.0\.0\.1|localhost):(\d{1,5})\/mcp$/.exec(url);
  const port = match ? Number(match[1]) : 0;
  if (!match || port < 1 || port > 65535) throw fault("invalid_endpoint");
  let token = typeof ep.token === "string" && ep.token.trim() ? ep.token.trim() : null;
  if (!token) {
    for (const p of tokenPaths) {
      try {
        const val = fs.readFileSync(p, "utf8").trim();
        if (val) { token = val; break; }
      } catch (error) {
        if (error.code === "ENOENT") continue;
        if (TRANSIENT_FS_CODES.has(error.code)) throw transientFault(error.code);
        throw error;
      }
    }
  }
  if (!token) throw fault("missing_token");
  return {
    url,
    token,
    instanceId: typeof ep.instance_id === "string" ? ep.instance_id : "",
    worldId: typeof ep.world_id === "string" && ep.world_id.trim() ? ep.world_id.trim() : "unknown_world",
    modVersion: ep.mod_version || "",
    forgeVersion: ep.forge_version || "",
    kotlinVersion: ep.kotlin_version || "",
  };
}

function formatStamp(d) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function parseToolPayload(text, contentType, id) {
  if (contentType?.includes("text/event-stream")) {
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n")
        .trim();
      if (!data || data === "[DONE]") continue;
      const rpc = JSON.parse(data);
      if (rpc.id === id) return rpc;
    }
    return null;
  }
  return JSON.parse(text);
}

function unwrapToolResult(rpc) {
  if (!rpc || rpc.error || rpc.result?.isError) throw fault("rpc_error");
  if (rpc.result?.structuredContent) return rpc.result.structuredContent;
  const content = rpc.result?.content;
  if (Array.isArray(content) && content.length > 0 && typeof content[0]?.text === "string") {
    return JSON.parse(content[0].text);
  }
  return rpc.result ?? null;
}

let stopRequested = false;
process.on("SIGINT", () => { stopRequested = true; });
process.on("SIGTERM", () => { stopRequested = true; });

async function postJsonRpc(ep, sessionId, msg, timeoutMs = 4000) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${ep.token}`,
  };
  if (sessionId) headers["MCP-Session-Id"] = sessionId;
  const res = await fetch(ep.url, {
    method: "POST", redirect: "error",
    headers,
    body: JSON.stringify(msg),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw fault("http_" + res.status);
  }
  const sid = res.headers.get("mcp-session-id");
  if (res.status === 202 || res.status === 204) return { sessionId: sid, data: null };
  const text = await res.text();
  if (!text.trim()) return { sessionId: sid, data: null };
  const rpc = parseToolPayload(text, res.headers.get("content-type"), msg.id);
  return { sessionId: sid, data: rpc };
}

async function closeSession(ep, sessionId) {
  if (!ep || !sessionId) return;
  try {
    const response = await fetch(ep.url, {
      method: "DELETE", redirect: "error",
      headers: { Authorization: `Bearer ${ep.token}`, "MCP-Session-Id": sessionId },
      signal: AbortSignal.timeout(800),
    });
    await response.body?.cancel();
  } catch { /* endpoint already gone */ }
}

let rpcSeq = 0;
async function connect(ep) {
  const init = await postJsonRpc(ep, null, {
    jsonrpc: "2.0", id: ++rpcSeq, method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {},
      clientInfo: { name: "geminiovo-telemetry-recorder", version: "1.1.0" } },
  });
  if (!init.sessionId || !init.data?.result) throw fault("initialize_failed");
  try {
    await postJsonRpc(ep, init.sessionId, { jsonrpc: "2.0", method: "notifications/initialized" });
    return init.sessionId;
  } catch (err) {
    await closeSession(ep, init.sessionId);
    throw err;
  }
}

// Keep measurements, never copy arbitrary MCP payloads, player text, item lists or locations.
function numbers(source, keys) {
  return Object.fromEntries(keys.filter(k => Number.isFinite(source?.[k])).map(k => [k, source[k]]));
}

function label(value) {
  return typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : "unknown";
}

function version(value) {
  return typeof value === "string" && /^\d[\w.+-]{0,31}$/.test(value) ? value : null;
}

function increment(counts, key) {
  counts[key] = (counts[key] ?? 0) + 1;
}

function range() {
  let n = 0, sum = 0, min = null, max = null;
  return {
    add(value) {
      if (!Number.isFinite(value)) return;
      sum += value;
      min = n ? Math.min(min, value) : value;
      max = n ? Math.max(max, value) : value;
      n++;
    },
    get avg() { return n ? Number((sum / n).toFixed(3)) : null; },
    get min() { return min; },
    get max() { return max; },
  };
}

const receiptCounts = ["taken_count", "put_count", "dropped_count", "delivered_count",
  "pending_unknown_count", "deficit_count"];
const settlementEvents = new Set(["plan_completed", "plan_blocked", "plan_paused",
  "plan_stopped", "plan_failed", "plan_invalidated", "delivery_updated", "late_evidence"]);
const TRACKED_NUMERIC_METRICS = [
  "tick_median_ms", "tick_p95_ms", "max_main_thread_stall_ms", "stop_latency_ms",
  "memory_used_mb", "loaded_chunks_count", "physics_advance_count",
  "model_wakeups", "mcp_roundtrips", "recorder_mcp_calls",
];
const HOST_UNMEASURED_KEYS = ["token_input", "token_output", "cache_read_tokens", "host_cost_usd"];

// A recorder does not own the model process. Only an explicit, timestamped, single-session export can meter it.
function readHostUsage(start, end) {
  if (!opts.usagePath) return { status: "unmeasured" };
  try {
    const { host_usage: usage } = alignHostUsageFile({ usagePath: opts.usagePath, overlapMode: opts.overlapMode });
    if (!usage.turns_count || usage.overlap_conflict || usage.rejected_records_count ||
        new Set(usage.turns.map(t => t.turn_index)).size !== usage.turns_count) return { status: "invalid_export" };
    for (const turn of usage.turns) {
      const ms = turn.timestamp_ms ?? Date.parse(turn.timestamp);
      if (!Number.isFinite(ms) || ms < start.getTime() || ms > end.getTime()) return { status: "outside_session" };
    }
    return { status: Number.isFinite(usage.totals.total_tokens) ? "measured" : "incomplete",
      totals: usage.totals, turns: usage.turns_count };
  } catch {
    return { status: "invalid_export" };
  }
}

function createRecording(ep) {
  const start = new Date();
  const base = formatStamp(start) + "_" + crypto.randomBytes(4).toString("hex");
  const ndjson = path.join(opts.outDir, base + ".ndjson");
  const versions = { mod_version: version(ep.modVersion), forge_version: version(ep.forgeVersion),
    kotlin_version: version(ep.kotlinVersion) };
  const write = (kind, data) => fs.appendFileSync(ndjson, JSON.stringify({
    kind, ts: new Date().toISOString(), ...data,
  }) + "\n", "utf8");
  const events = Object.create(null), rescues = Object.create(null);
  const jobs = new Map(), pending = new Map(), aliases = new Map();
  const median = range(), p95 = range(), stall = range(), stopLatency = range(), mem = range(), chunks = range();
  const sawMetrics = new Set();
  let cursor = 0, ownCalls = 0, metricsSamples = 0, eventPolls = 0, briefChanges = 0;
  let resyncCount = 0, missingReceipts = 0, disconnects = 0, missingReceiptField = false;
  let lastBrief = "", latest = {};
  function alias(job) {
    if (!job) return null;
    if (!aliases.has(job)) aliases.set(job, "job-" + (aliases.size + 1));
    return aliases.get(job);
  }
  write("session_start", versions);
  log("recording " + path.basename(ndjson));

  function recordEvents(payload) {
    if (!Array.isArray(payload.events) || !Number.isSafeInteger(payload.cursor)) throw fault("invalid_events");
    eventPolls++;
    if (payload.resync_required) {
      resyncCount++;
      write("resync_required", { previous_cursor: cursor, ...numbers(payload, ["earliest_seq", "cursor"]) });
    }
    for (const ev of payload.events) {
      const type = label(ev.type);
      const id = ev.job_id ?? ev.invalidated_job_id;
      const event = { type, ...numbers(ev, ["seq", "tick", "stop_latency_ms", "stop_latency_ticks",
        "target", "received", "remaining", "pending", "plan_rev", "receipt_version", "amount"]) };
      if (typeof id === "string" && id) {
        event.job_id = alias(id);
        if (settlementEvents.has(type)) pending.set(id, { trigger: type, attempts: 0 });
      }
      increment(events, type);
      if (type === "self_rescue") {
        event.kind = label(ev.kind);
        if (ev.requires_decision === true || ev.decision_required === true) event.requires_decision = true;
        increment(rescues, event.kind);
      }
      if (type === "plan_stopped" && Number.isFinite(ev.stop_latency_ms)) {
        stopLatency.add(ev.stop_latency_ms);
        sawMetrics.add("stop_latency_ms");
      }
      if (ev.status) event.status = label(ev.status);
      if (ev.pause_reason) event.pause_reason = label(ev.pause_reason);
      write("event", { event });
    }
    cursor = payload.cursor;
    const brief = payload.brief_state;
    if (!brief) return;
    const state = { ...numbers(brief, ["health", "food_level", "plan_rev", "receipt_version"]),
      stopped: brief.stopped === true, active_job_id: alias(brief.active_job_id) };
    const fp = JSON.stringify(state);
    if (fp !== lastBrief) {
      lastBrief = fp;
      briefChanges++;
      write("brief_state", { state: { ...state, ...numbers(brief, ["tick", "captured_at_tick"]) } });
    }
  }

  function recordReceipt(id, trigger, response) {
    const job = response.job ?? response;
    const hasReceipt = Boolean(job.receipt && typeof job.receipt === "object" && !Array.isArray(job.receipt));
    const receipt = hasReceipt ? job.receipt : null;
    const hasOps = Boolean(receipt && Array.isArray(receipt.operations));
    if (!hasReceipt || !hasOps) missingReceiptField = true;
    const delivery = job.delivery ? numbers(job.delivery, ["target", "received", "remaining", "pending"]) : null;
    const harvest = job.harvest ?? job.harvest_summary;
    const status = label(job.status);
    const entry = {
      trigger, job_id: alias(id), status, pause_reason: job.pause_reason ? label(job.pause_reason) : null,
      ...numbers(job, ["plan_rev", "receipt_version", "captured_at_tick", "completed_steps", "total_steps"]),
      delivery,
      receipt: receipt ? { ...numbers(receipt, receiptCounts), effects: label(receipt.effects),
        operations: hasOps ? receipt.operations.map(op => ({
          kind: label(op.kind), effects: label(op.effects), evidence_source: label(op.evidence_source),
          late_evidence_applied: op.late_evidence_applied === true,
          ...numbers(op, [...receiptCounts, "issued_at_tick", "settled_at_tick"]),
        })) : null } : null,
      harvest_summary: harvest ? { ...numbers(harvest, ["matched", "confirmed", "skipped", "remaining", "failed"]),
        stop_reason: label(harvest.stop_reason), truncated: harvest.truncated === true } : null,
      decision_trace: numbers(job.decision_trace, ["kotlin_decision_count"]),
      duration_ms: Number.isFinite(job.metrics?.task_duration_ms) ? job.metrics.task_duration_ms : null,
    };
    write("job_receipt", entry);
    const delivered = delivery && Number.isFinite(delivery.received)
      ? delivery.received
      : (hasReceipt && Number.isFinite(entry.receipt.delivered_count) ? entry.receipt.delivered_count : null);
    const deficit = hasReceipt && Number.isFinite(entry.receipt.deficit_count) ? entry.receipt.deficit_count : null;
    jobs.set(id, { status, delivered, deficit });
  }

  function recordMetrics(status) {
    const m = status.metrics;
    if (!m || typeof m !== "object") throw fault("missing_metrics");
    for (const key of TRACKED_NUMERIC_METRICS) {
      if (Number.isFinite(m[key])) sawMetrics.add(key);
    }
    const hasLookahead = Boolean(m.lookahead && typeof m.lookahead === "object" && !Array.isArray(m.lookahead));
    if (hasLookahead) sawMetrics.add("lookahead");
    median.add(m.tick_median_ms);
    p95.add(m.tick_p95_ms);
    stall.add(m.max_main_thread_stall_ms);
    stopLatency.add(m.stop_latency_ms);
    mem.add(m.memory_used_mb);
    chunks.add(m.loaded_chunks_count);
    metricsSamples++;
    const serverSeparated = Number.isFinite(m.mcp_roundtrips) && Number.isFinite(m.recorder_mcp_calls);
    const totalMcp = serverSeparated
      ? (Number.isFinite(m.total_mcp_calls) ? m.total_mcp_calls : m.mcp_roundtrips + m.recorder_mcp_calls)
      : (Number.isFinite(m.mcp_roundtrips) ? m.mcp_roundtrips : null);
    const agentExact = serverSeparated ? m.mcp_roundtrips : null;
    const agentEst = serverSeparated
      ? m.mcp_roundtrips
      : (Number.isFinite(m.mcp_roundtrips) ? Math.max(0, m.mcp_roundtrips - ownCalls) : null);
    const mcpSource = serverSeparated
      ? "server_separated"
      : (Number.isFinite(m.mcp_roundtrips) ? "client_estimated" : "unavailable");
    latest = {
      ...numbers(m, ["tick_median_ms", "tick_p95_ms", "max_main_thread_stall_ms",
        "stop_latency_ms", "stop_latency_ticks", "memory_used_mb", "loaded_chunks_count",
        "physics_advance_count", "model_wakeups", "task_duration_ms"]),
      last_tick_intent_owner: label(m.last_tick_intent_owner),
      lookahead: hasLookahead ? numbers(m.lookahead, ["attempts", "hits", "invalidations", "wasted_path_expansions"]) : null,
      raw_total_mcp_roundtrips: totalMcp,
      recorder_mcp_calls_server: serverSeparated ? m.recorder_mcp_calls : null,
      recorder_own_mcp_calls: ownCalls,
      agent_mcp_roundtrips: agentExact,
      agent_mcp_roundtrips_est: agentEst,
      mcp_roundtrip_source: mcpSource,
      // Forge counts wakeups, it does not meter the model host's tokens or cost.
      token_input: Number.isFinite(m.token_input) ? m.token_input : "unmeasured",
      token_output: Number.isFinite(m.token_output) ? m.token_output : "unmeasured",
      cache_read_tokens: Number.isFinite(m.cache_read_tokens) ? m.cache_read_tokens : "unmeasured",
      host_cost_usd: Number.isFinite(m.host_cost_usd) ? m.host_cost_usd : "unmeasured",
    };
    write("metrics", { ...latest, ...numbers(status, ["health", "food_level"]),
      owner_bound: status.owner_bound === true, companion_present: status.companion_present === true,
      active_job_id: alias(status.active_job_id), stopped: status.stopped === true });
    if (metricsSamples === 1) log("first_sample " + path.basename(ndjson));
  }

  function recordDisconnect(code) {
    disconnects++;
    write("disconnect", { error_code: code, session_closed: true });
  }

  function recordReconnect() {
    write("reconnect", {});
  }

  async function sample(live, sid) {
    const call = async (name, args) => {
      const reply = await postJsonRpc(live, sid, {
        jsonrpc: "2.0", id: ++rpcSeq, method: "tools/call", params: { name, arguments: args },
      });
      ownCalls++;
      const payload = unwrapToolResult(reply.data);
      if (!payload || payload.ok === false) throw fault(name + "_failed");
      return payload;
    };
    const payload = await call("get_events", {
      after: cursor, wait_s: 0, wait_mode: "immediate", summary: false, brief_state: true,
    });
    recordEvents(payload);
    // Fetch the latest snapshot once per job per poll, including resumes and late pickups.
    for (const [id, item] of pending) {
      let response;
      try {
        response = await call("plan_query", { job_id: id, detail: "full" });
      } catch (err) {
        if (err.code === "http_404" || err.code === "http_401") throw err;
        if (++item.attempts >= 3) {
          pending.delete(id);
          missingReceipts++;
          write("missing_receipt", {
            job_id: alias(id), trigger: item.trigger, attempts: item.attempts, error_code: errorCode(err),
          });
        }
        log("receipt_retry " + alias(id) + " " + errorCode(err), true);
        continue;
      }
      recordReceipt(id, item.trigger, response);
      pending.delete(id);
    }
    recordMetrics(await call("companion_status", { include_metrics: true }));
  }

  function finish(reason) {
    const end = new Date();
    const duration = (end - start) / 1000;
    for (const [id, item] of pending) {
      write("missing_receipt", {
        job_id: alias(id), trigger: item.trigger, attempts: item.attempts, error_code: "session_ended",
      });
    }
    const outcomes = Object.create(null);
    let delivered = 0, deficit = 0, missingDelivered = false, missingDeficit = false;
    for (const job of jobs.values()) {
      increment(outcomes, job.status);
      if (job.delivered === null) missingDelivered = true;
      else delivered += job.delivered;
      if (job.deficit === null) missingDeficit = true;
      else deficit += job.deficit;
    }
    const totalDelivered = eventPolls === 0 ? null : (missingDelivered ? null : delivered);
    const totalDeficit = eventPolls === 0 ? null : (missingDeficit ? null : deficit);
    const host = readHostUsage(start, end);
    if (opts.usagePath && host.status !== "measured") log("host_usage " + host.status, true);
    const tokenInput = host.totals?.total_input_tokens ?? latest.token_input ?? "unmeasured";
    const tokenOutput = host.totals?.output_tokens ?? latest.token_output ?? "unmeasured";
    const cacheReadTokens = host.totals?.cache_read_tokens ?? latest.cache_read_tokens ?? "unmeasured";
    const hostCostUsd = host.totals?.cost_usd ?? latest.host_cost_usd ?? "unmeasured";
    const unavailable = new Set();
    if (metricsSamples === 0) unavailable.add("metrics");
    for (const key of TRACKED_NUMERIC_METRICS) {
      if (!sawMetrics.has(key)) unavailable.add(key);
    }
    if (stopLatency.max === null) unavailable.add("stop_latency_ms");
    if (!sawMetrics.has("lookahead")) unavailable.add("lookahead");
    if (missingReceiptField) unavailable.add("receipt");
    if (missingDelivered) unavailable.add("delivery");
    if (missingDeficit) unavailable.add("deficit");
    for (const [k, v] of [["token_input", tokenInput], ["token_output", tokenOutput],
      ["cache_read_tokens", cacheReadTokens], ["host_cost_usd", hostCostUsd]]) {
      if (v === "unmeasured") unavailable.add(k);
    }
    const la = latest.lookahead;
    const summary = {
      started_at: start.toISOString(), ended_at: end.toISOString(), duration_s: duration, end_reason: reason,
      ...versions, event_counts: events, self_rescue_counts: rescues,
      hurt_count: eventPolls > 0 ? (events.companion_hurt ?? 0) : null,
      death_count: eventPolls > 0 ? (events.companion_died ?? 0) : null,
      stop_count: eventPolls > 0 ? (events.plan_stopped ?? 0) : null,
      max_stop_latency_ms: stopLatency.max,
      tick_ms_summary: { samples: metricsSamples, median_avg: median.avg, median_max: median.max,
        p95_avg: p95.avg, p95_max: p95.max },
      max_stall_ms: stall.max, memory_mb_min_max: { min: mem.min, max: mem.max },
      loaded_chunks_min_max: { min: chunks.min, max: chunks.max },
      physics_advance_final: latest.physics_advance_count ?? null, brief_state_changes: briefChanges,
      job_outcomes: outcomes, jobs_recorded: jobs.size,
      total_delivered: totalDelivered, total_deficit: totalDeficit,
      resync_count: resyncCount, missing_receipts: missingReceipts + pending.size,
      disconnect_count: disconnects, unavailable_metrics: [...unavailable].sort(),
      lookahead_final: la ?? null,
      lookahead_hit_rate: la?.attempts > 0 && Number.isFinite(la.hits) ? Number((la.hits / la.attempts).toFixed(3)) : null,
      recorder_own_mcp_calls: ownCalls,
      recorder_mcp_calls_server: latest.recorder_mcp_calls_server ?? null,
      raw_total_mcp_roundtrips: latest.raw_total_mcp_roundtrips ?? null,
      agent_mcp_roundtrips: latest.agent_mcp_roundtrips ?? null,
      agent_mcp_roundtrips_est: latest.agent_mcp_roundtrips_est ?? null,
      mcp_roundtrip_source: latest.mcp_roundtrip_source ?? "unavailable",
      model_wakeups: latest.model_wakeups ?? null,
      host_metering: host.status, host_turns: host.turns ?? "unmeasured",
      token_input: tokenInput, token_output: tokenOutput,
      cache_read_tokens: cacheReadTokens, host_cost_usd: hostCostUsd,
      ndjson_file: path.basename(ndjson),
    };
    write("session_end", { end_reason: reason, duration_s: duration });
    const target = path.join(opts.outDir, base + ".summary.json");
    fs.writeFileSync(target + ".tmp", JSON.stringify(summary, null, 2) + "\n");
    fs.renameSync(target + ".tmp", target);
    log("saved " + path.basename(target) + " " + reason);
  }
  return { sample, finish, recordDisconnect, recordReconnect };
}

async function main() {
  if (!acquireLock()) return;
  let recording = null, connected = null, sid = null;
  let failures = 0, lastError = "", waitingSince = Date.now();
  const disconnect = async () => {
    await closeSession(connected, sid);
    sid = null;
    connected = null;
  };
  log("waiting");
  try {
    while (!stopRequested) {
      try {
        const ep = readEndpoint();
        if (connected && (!ep || ep.instanceId !== connected.instanceId || ep.worldId !== connected.worldId)) {
          await disconnect();
          recording.finish(ep ? "instance_changed" : "endpoint_removed");
          recording = null;
          if (!opts.watch) break;
          waitingSince = Date.now();
          failures = 0;
          lastError = "";
          log("waiting");
        }
        if (ep) {
          if (sid && (ep.url !== connected.url || ep.token !== connected.token)) {
            await closeSession(connected, sid);
            sid = null;
          }
          if (!sid) {
            sid = await connect(ep);
            connected = ep;
            if (recording) {
              recording.recordReconnect();
              log("reconnected");
            } else recording = createRecording(ep);
          }
          await recording.sample(ep, sid);
          failures = 0;
          lastError = "";
          waitingSince = Date.now();
        }
      } catch (error) {
        // Disk failures cannot be repaired by opening another HTTP session.
        if (error.path) throw error;
        const code = errorCode(error);
        if (lastError !== code) log("retry " + code, true);
        lastError = code;
        failures++;
        if (!error.transientEndpoint || failures >= 3) {
          if (recording && sid) recording.recordDisconnect(code);
          await closeSession(connected, sid);
          sid = null;
        }
        if (recording && !opts.watch && failures >= 3) {
          recording.finish("connection_lost");
          recording = null;
          break;
        }
      }
      if (!sid && opts.waitTimeoutSec > 0 && Date.now() - waitingSince >= opts.waitTimeoutSec * 1000) {
        if (opts.watch) {
          try {
            waitingSince = Math.max(waitingSince, fs.statSync(lockPath).mtimeMs);
          } catch (err) {
            if (err.code !== "ENOENT") throw err;
          }
          if (Date.now() - waitingSince < opts.waitTimeoutSec * 1000) continue;
        }
        log("wait_timeout");
        if (recording) {
          recording.finish("connection_lost");
          recording = null;
        }
        break;
      }
      if (!stopRequested) await sleep(failures > 1 ? Math.min(opts.intervalMs * failures, 10000) : opts.intervalMs);
    }
  } finally {
    await disconnect();
    if (recording) recording.finish(stopRequested ? "signal" : "error");
  }
}

main().catch(error => {
  log("fatal " + errorCode(error), true);
  process.exitCode = 1;
}).finally(releaseLock);
