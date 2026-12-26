import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const homeDir = process.env.GEMINI_OVO_FORGE_HOME?.trim() || path.join(os.homedir(), ".gemini-ovo-forge");
const endpointPath = path.join(homeDir, "runtime-endpoint.json");
const tokenPaths = [path.join(homeDir, "mcp-token"), path.join(homeDir, "token")];

let sessionId = null;
let sessionGeneration = 0;
let sessionEndpoint = null;
let lastEndpointKey = null;
let lastInitialize = null;
let sessionChangePending = false;
let closing = false;
let stopGeneration = 0;
let latestStopPromise = Promise.resolve();
let syntheticId = 0;
const inflight = new Set();
const activePlanWaits = new Set();
const sleepTimers = new Set();

function isProtectionListTool(msg) {
  return msg?.method === "tools/call"
    && msg.params?.name === "protection"
    && String(msg.params?.arguments?.action ?? "").trim().toLowerCase() === "list";
}

function isReadOnlyTool(tool, msg) {
  return tool === "observe"
    || tool === "plan_query"
    || tool === "companion_status"
    || isProtectionListTool(msg);
}

function isSplitPlanSubmit(tool, msg) {
  if (tool !== "plan_submit") return false;
  if (process.env.GEMINI_OVO_BRIDGE_INLINE_WAIT === "1") return false;
  const waitS = msg.params?.arguments?.wait_s;
  return typeof waitS === "number" && Number.isFinite(waitS) && waitS > 0 && waitS <= 45;
}

function isActiveJobStatus(status) {
  return status === "queued" || status === "running" || status === "waiting";
}

function extractToolPayload(parsed) {
  if (parsed?.result?.structuredContent && typeof parsed.result.structuredContent === "object") {
    return parsed.result.structuredContent;
  }
  const text = parsed?.result?.content?.[0]?.text;
  if (typeof text === "string") {
    try {
      const obj = JSON.parse(text);
      if (obj && typeof obj === "object") return obj;
    } catch { /* Non-JSON tool content */ }
  }
  return null;
}

function buildToolResultRpc(id, payload, compact) {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      ...(!compact && { structuredContent: payload }),
      content: [{ type: "text", text: JSON.stringify(payload) }],
      isError: false,
    },
  };
}

function abortableSleep(ms, signal) {
  if (closing || ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      sleepTimers.delete(t);
      clearTimeout(t);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const t = setTimeout(finish, ms);
    sleepTimers.add(t);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

function requireCurrentWriter(queuedGeneration) {
  if (!sessionId || sessionChangePending || queuedGeneration !== sessionGeneration) {
    throw new Error("Session changed. Check companion_status and prior results before writing.");
  }
}

function readEndpoint() {
  if (!fs.existsSync(endpointPath)) {
    throw new Error(`Missing ${endpointPath}. Launch Minecraft 1.20.1 with the GeminiOVO Forge mod and open a world first.`);
  }
  const ep = JSON.parse(fs.readFileSync(endpointPath, "utf8"));
  const url = typeof ep.url === "string" && ep.url.trim() ? ep.url.trim() : null;
  if (!url) throw new Error(`Invalid endpoint URL in ${endpointPath}.`);
  let token = typeof ep.token === "string" && ep.token.trim() ? ep.token.trim() : null;
  if (!token) {
    for (const p of tokenPaths) {
      if (fs.existsSync(p)) {
        const val = fs.readFileSync(p, "utf8").trim();
        if (val) { token = val; break; }
      }
    }
  }
  if (!token) throw new Error(`Missing MCP token in ${endpointPath} or ${tokenPaths[0]}.`);
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex").slice(0, 16);
  const key = `${ep.instance_id || ""}|${url}|${tokenHash}`;
  if (key !== lastEndpointKey) {
    if (lastEndpointKey !== null) {
      sessionChangePending = true;
    }
    sessionId = null;
    sessionGeneration++;
    lastEndpointKey = key;
  }
  return { url, token, key };
}

function sendLine(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sendRpcError(id, message, code = -32000) {
  sendLine({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
}

function emitSse(text) {
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n")
      .trim();
    if (!data || data === "[DONE]") continue;
    process.stdout.write(`${JSON.stringify(JSON.parse(data))}\n`);
  }
}

async function post(ep, msg, opts = {}) {
  const { internal = false, capture = false, signal = null, sentSessionOverride = undefined } = opts;
  const headers = {
    "Content-Type": "application/json", Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${ep.token}`,
  };
  const initializing = msg.method === "initialize";
  const generation = initializing ? ++sessionGeneration : sessionGeneration;
  const tool = msg.method === "tools/call" ? msg.params?.name : null;
  const sentSession = sentSessionOverride !== undefined ? sentSessionOverride : sessionId;
  if (sentSession !== sessionId || ep.key !== lastEndpointKey) throw new Error("Session changed. Check companion_status.");
  if (sentSession) headers["MCP-Session-Id"] = sentSession;
  const controller = new AbortController();
  inflight.add(controller);
  const signals = [controller.signal, AbortSignal.timeout(65000)];
  if (signal) signals.push(signal);
  try {
    const res = await fetch(ep.url, {
      method: "POST", headers, body: JSON.stringify(msg),
      signal: AbortSignal.any(signals),
    });
    const body = await res.text();
    if (generation !== sessionGeneration || sentSession !== sessionId || ep.key !== lastEndpointKey) {
      throw new Error("Session changed. Check companion_status and prior results before writing.");
    }
    if (res.status === 404 && sentSession) {
      sessionId = null;
      sessionGeneration++;
      sessionChangePending = true;
    }
    if (internal && (!res.ok || !body.trim())) throw new Error("Session initialization failed");
    if (res.status === 202 || res.status === 204) return null;
    if (!body.trim()) {
      if (capture) throw new Error("Empty MCP response (HTTP " + res.status + ")");
      if (msg.id !== undefined) sendRpcError(msg.id, "Empty MCP response (HTTP " + res.status + ")");
      return null;
    }
    if (res.headers.get("content-type")?.includes("text/event-stream")) {
      if (capture) throw new Error("Unexpected SSE response for split wait request");
      emitSse(body);
      return null;
    }
    const parsed = JSON.parse(body);
    if (initializing && res.ok && parsed.result && !parsed.error) {
      sessionId = res.headers.get("mcp-session-id");
      sessionEndpoint = ep;
      if (!sessionId) throw new Error("Session initialization failed");
      if (sentSession) sessionChangePending = true;
    }
    if (internal) {
      if (!res.ok || !sessionId) throw new Error("Session initialization failed");
      return null;
    }
    if (sentSession && res.ok && tool === "companion_status" && !parsed.result?.isError) {
      const status = extractToolPayload(parsed);
      if (status?.ok === true && status.world_ready !== false) sessionChangePending = false;
    }
    if (capture) {
      if (!res.ok && !parsed.jsonrpc) {
        throw new Error("HTTP " + res.status + ": " + (parsed.error_code || "MCP error"));
      }
      return { parsed, sentSession, status: res.status };
    }
    if (!res.ok && !parsed.jsonrpc) {
      if (msg.id !== undefined) sendRpcError(msg.id, "HTTP " + res.status + ": " + (parsed.error_code || "MCP error"));
    } else sendLine(parsed);
    return null;
  } finally {
    inflight.delete(controller);
  }
}

function mergeSplitResult(payload, evPayload) {
  const merged = { ...payload };
  delete merged.submit_cursor;
  merged.ok = true;
  merged.cursor = evPayload.cursor;
  merged.events = Array.isArray(evPayload.events) ? evPayload.events : [];
  if (evPayload.resync_required) {
    merged.resync_required = true;
    if (evPayload.earliest_seq !== undefined) merged.earliest_seq = evPayload.earliest_seq;
  }
  if (evPayload.long_poll_busy) {
    merged.long_poll_busy = true;
    if (evPayload.retry_after_ms !== undefined) merged.retry_after_ms = evPayload.retry_after_ms;
  }
  if (evPayload.brief_state && typeof evPayload.brief_state === "object") {
    const job = evPayload.brief_state.job;
    if (job && payload.job_id && (job.job_id !== payload.job_id || job.plan_rev < payload.plan_rev)) {
      merged.wait_interrupted = true;
      merged.detail = "No matching job revision. Continue get_events by the accepted job_id. Do not resubmit.";
      return merged;
    }
    merged.brief_state = evPayload.brief_state;
    if (job && typeof job === "object") {
      if (job.status !== undefined) merged.status = job.status;
      if (job.plan_rev !== undefined) merged.plan_rev = job.plan_rev;
      delete merged.queued_reason;
      delete merged.blocking_ops;
      delete merged.next_action;
      if (evPayload.brief_state.mode === "full" && evPayload.brief_state.snapshot_id && job.job_id === payload.job_id) {
        delete merged.job_id;
        delete merged.status;
        delete merged.plan_rev;
      }
    }
  }
  return merged;
}

function buildInterruptedResult(payload, after) {
  const out = { ...payload };
  delete out.submit_cursor;
  out.ok = true;
  out.cursor = after;
  out.events = [];
  out.wait_interrupted = true;
  out.detail = "Wait interrupted after plan acceptance; do not resubmit. Query plan_query or get_events from cursor.";
  return out;
}

async function submitSplitPlan(msg, generation, queuedGeneration) {
  if (closing) return null;
  try {
    if (generation !== stopGeneration) {
      throw new Error("Cancelled by a newer stop. Query current state before retrying.");
    }
    const ep = readEndpoint();
    requireCurrentWriter(queuedGeneration);
    if (closing || generation !== stopGeneration) throw new Error("Cancelled by stop");
    const args = msg.params?.arguments ?? {};
    const waitS = args.wait_s;
    const submitMsg = {
      ...msg,
      params: {
        ...msg.params,
        arguments: { ...args, wait_s: 0, report_cursor: true },
      },
    };
    const res = await post(ep, submitMsg, { capture: true });
    if (!res || closing) return null;
    const { parsed, sentSession } = res;
    const payload = extractToolPayload(parsed);
    if (!payload || payload.ok !== true || parsed.error) {
      sendLine(parsed);
      return null;
    }
    const after = typeof payload.submit_cursor === "number"
      ? payload.submit_cursor
      : (typeof args.after === "number" ? args.after : 0);
    return {
      ep,
      sentSession,
      msgId: msg.id,
      payload,
      jobId: typeof payload.job_id === "string" && payload.job_id.trim() ? payload.job_id : null,
      after,
      active: isActiveJobStatus(payload.status),
      compact: args.compact === true,
      wantDelta: args.want_delta === true,
      watchItems: args.watch_items,
      waitS,
      generation,
    };
  } catch (err) {
    if (!closing && msg.id !== undefined) sendRpcError(msg.id, "Forge MCP: " + err.message);
    return null;
  }
}

async function waitForSplitPlan(ctx) {
  if (closing) return;
  const deadline = Date.now() + ctx.waitS * 1000;
  const waiter = {
    stopTriggered: ctx.generation !== stopGeneration,
    stopPromise: ctx.generation !== stopGeneration ? latestStopPromise : null,
    controller: new AbortController(),
    notifyStop(stopPromise) {
      this.stopTriggered = true;
      this.stopPromise = stopPromise;
      this.controller.abort();
    },
  };
  activePlanWaits.add(waiter);
  try {
    let finalSnapshotAfterStop = false;
    while (!closing) {
      if (waiter.stopTriggered && !finalSnapshotAfterStop) {
        if (waiter.stopPromise) {
          try { await waiter.stopPromise; } catch { /* Best effort wait for stop RPC. */ }
        }
        finalSnapshotAfterStop = true;
        waiter.controller = new AbortController();
      }
      const remainingS = (!ctx.active || waiter.stopTriggered)
        ? 0
        : Math.max(0, (deadline - Date.now()) / 1000);
      const getEventsArgs = {
        after: ctx.after,
        wait_s: remainingS,
        wait_mode: "attention",
        summary: true,
        brief_state: true,
        watch_items: ctx.watchItems,
        ...(ctx.compact && { compact: true }),
      };
      if (ctx.jobId) {
        getEventsArgs.job_id = ctx.jobId;
        getEventsArgs.continuation = true;
        if (ctx.wantDelta) getEventsArgs.want_delta = true;
      }
      const pollMsg = {
        jsonrpc: "2.0",
        id: `bridge-wait-${++syntheticId}`,
        method: "tools/call",
        params: { name: "get_events", arguments: getEventsArgs },
      };
      let res;
      try {
        res = await post(ctx.ep, pollMsg, {
          capture: true,
          signal: waiter.controller.signal,
          sentSessionOverride: ctx.sentSession,
        });
      } catch (err) {
        if (closing) return;
        if (waiter.stopTriggered && !finalSnapshotAfterStop) {
          continue;
        }
        if (ctx.msgId !== undefined) {
          sendLine(buildToolResultRpc(ctx.msgId, buildInterruptedResult(ctx.payload, ctx.after), ctx.compact));
        }
        return;
      }
      if (closing) return;
      if (!res) {
        if (ctx.msgId !== undefined) {
          sendLine(buildToolResultRpc(ctx.msgId, buildInterruptedResult(ctx.payload, ctx.after), ctx.compact));
        }
        return;
      }
      const evPayload = extractToolPayload(res.parsed);
      if (!evPayload || evPayload.ok !== true || res.parsed.error) {
        if (ctx.msgId !== undefined) {
          sendLine(buildToolResultRpc(ctx.msgId, buildInterruptedResult(ctx.payload, ctx.after), ctx.compact));
        }
        return;
      }
      if (evPayload.long_poll_busy && ctx.active && !waiter.stopTriggered && Date.now() < deadline) {
        const retryMs = Math.min(
          Math.max(10, Number(evPayload.retry_after_ms) || 250),
          Math.max(10, deadline - Date.now()),
        );
        await abortableSleep(retryMs, waiter.controller.signal);
        continue;
      }
      if (ctx.msgId !== undefined) {
        sendLine(buildToolResultRpc(ctx.msgId, mergeSplitResult(ctx.payload, evPayload), ctx.compact));
      }
      return;
    }
  } finally {
    activePlanWaits.delete(waiter);
  }
}

let serial = Promise.resolve();
let initialized = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (raw) => {
  if (!raw.trim() || closing) return;
  let msg;
  try { msg = JSON.parse(raw); }
  catch { return sendRpcError(null, "Invalid JSON received on stdio", -32700); }
  if (!msg || typeof msg.method !== "string") return sendRpcError(msg?.id, "Invalid MCP request", -32600);
  const tool = msg.method === "tools/call" ? msg.params?.name : null;
  const stop = tool === "stop";
  const poll = tool === "get_events";
  const readOnly = isReadOnlyTool(tool, msg);
  const splitSubmit = isSplitPlanSubmit(tool, msg);
  if (stop) stopGeneration++;
  const generation = stopGeneration;
  const queuedGeneration = sessionGeneration;
  const write = tool && !readOnly && (!poll || String(msg.params?.arguments?.wait_mode).toLowerCase() === "initiative");
  const run = async () => {
    if (closing) return;
    try {
      if (tool && !poll && !stop && generation !== stopGeneration) {
        throw new Error("Cancelled by a newer stop. Query current state before retrying.");
      }
      if (msg.method === "initialize") lastInitialize = msg;
      const ep = readEndpoint();
      if (write) requireCurrentWriter(queuedGeneration);
      else if (msg.method !== "initialize" && !sessionId && lastInitialize) await ensureSession(ep);
      if (closing || (generation !== stopGeneration && !poll && !stop)) throw new Error("Cancelled by stop");
      await post(ep, msg);
    } catch (err) {
      if (!closing && msg.id !== undefined) sendRpcError(msg.id, "Forge MCP: " + err.message);
    }
  };
  // Long polls, read-only queries, and emergency stop must never queue behind writes or long waits.
  // Ordinary writes remain ordered; plan_submit(wait_s > 0) submits on serial and waits off-serial.
  if (stop) {
    const p = run();
    latestStopPromise = p;
    // Stop bypasses earlier writes. Later writes wait for its acknowledgement so a delayed
    // cancellation cannot wipe out a fresh plan. Read-only queries and long polls stay independent.
    serial = Promise.all([serial, p]).then(() => {});
    for (const waiter of activePlanWaits) waiter.notifyStop(p);
  } else if (poll || readOnly) {
    void initialized.then(run);
  } else if (splitSubmit) {
    const submitPromise = serial.then(() => submitSplitPlan(msg, generation, queuedGeneration));
    serial = submitPromise.then(() => {});
    void submitPromise.then((ctx) => (ctx ? waitForSplitPlan(ctx) : undefined));
  } else {
    serial = serial.then(run);
    if (msg.method === "initialize") initialized = serial;
  }
});

let reconnect = null;
let reconnectKey = null;
function ensureSession(ep) {
  if (!reconnect || reconnectKey !== ep.key) {
    reconnectKey = ep.key;
    const p = post(ep, lastInitialize, { internal: true }).finally(() => {
      if (reconnect === p) {
        reconnect = null;
        reconnectKey = null;
      }
    });
    reconnect = p;
  }
  return reconnect;
}

async function shutdown() {
  if (closing) return;
  closing = true;
  rl.close();
  for (const t of sleepTimers) clearTimeout(t);
  sleepTimers.clear();
  for (const waiter of activePlanWaits) waiter.controller.abort();
  for (const controller of inflight) controller.abort();
  if (sessionId && sessionEndpoint) {
    try {
      await fetch(sessionEndpoint.url, {
        method: "DELETE", signal: AbortSignal.timeout(1000),
        headers: { Authorization: `Bearer ${sessionEndpoint.token}`, "MCP-Session-Id": sessionId },
      });
    } catch { /* The local endpoint may already have closed. */ }
  }
  process.stdin.unref?.();
}
rl.on("close", shutdown);
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
