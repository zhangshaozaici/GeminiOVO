import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const homeDir = process.env.GEMINI_OVO_FORGE_HOME?.trim() || path.join(os.homedir(), ".gemini-ovo-forge");
const endpointPath = path.join(homeDir, "runtime-endpoint.json");
const tokenPaths = [path.join(homeDir, "mcp-token"), path.join(homeDir, "token")];

let sessionId = null;
let sessionEndpoint = null;
let lastEndpointKey = null;
let lastInitialize = null;
let sessionChangePending = false;
let closing = false;
let stopGeneration = 0;
const inflight = new Set();

function isProtectionListTool(msg) {
  return msg?.method === "tools/call"
    && msg.params?.name === "protection"
    && String(msg.params?.arguments?.action ?? "").trim().toLowerCase() === "list";
}

function isAllowedDuringSessionChange(tool, msg) {
  if (!tool) return true;
  if (tool === "stop" || tool === "get_events") return true;
  if (tool === "observe" || tool === "plan_query" || tool === "companion_status" || tool === "companion_join") return true;
  return isProtectionListTool(msg);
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

async function post(ep, msg, internal = false) {
  const headers = {
    "Content-Type": "application/json", Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${ep.token}`,
  };
  const initializing = msg.method === "initialize";
  const tool = msg.method === "tools/call" ? msg.params?.name : null;
  const sentSession = initializing ? null : sessionId;
  if (sentSession) headers["MCP-Session-Id"] = sentSession;
  const controller = new AbortController();
  inflight.add(controller);
  try {
    const res = await fetch(ep.url, {
      method: "POST", headers, body: JSON.stringify(msg),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(65000)]),
    });
    if (initializing && res.ok && ep.key === lastEndpointKey) {
      sessionId = res.headers.get("mcp-session-id");
      sessionEndpoint = ep;
      if (!internal) sessionChangePending = false;
    } else if (!internal && res.ok && ep.key === lastEndpointKey && (tool === "companion_status" || tool === "companion_join")) {
      sessionChangePending = false;
    }
    if (res.status === 404 && sentSession && sessionId === sentSession) {
      sessionId = null;
      sessionChangePending = true;
    }
    if (res.status === 202 || res.status === 204) return;
    const body = await res.text();
    if (internal) {
      if (!res.ok || !sessionId) throw new Error("Session initialization failed");
      return;
    }
    if (!body.trim()) {
      if (msg.id !== undefined) sendRpcError(msg.id, "Empty MCP response (HTTP " + res.status + ")");
      return;
    }
    if (res.headers.get("content-type")?.includes("text/event-stream")) return emitSse(body);
    const parsed = JSON.parse(body);
    if (!res.ok && !parsed.jsonrpc) {
      if (msg.id !== undefined) sendRpcError(msg.id, "HTTP " + res.status + ": " + (parsed.error_code || "MCP error"));
    } else sendLine(parsed);
  } finally {
    inflight.delete(controller);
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
  if (stop) stopGeneration++;
  const generation = stopGeneration;
  const run = async () => {
    if (closing) return;
    try {
      if (tool && !poll && !stop && generation !== stopGeneration) {
        throw new Error("Cancelled by a newer stop. Query current state before retrying.");
      }
      if (msg.method === "initialize") lastInitialize = msg;
      const ep = readEndpoint();
      if (msg.method !== "initialize" && !stop) {
        if (sessionChangePending && !isAllowedDuringSessionChange(tool, msg)) {
          throw new Error("Session changed. Check companion_status and prior results before writing.");
        }
        if (!sessionId && lastInitialize) {
          await ensureSession(ep);
        }
      }
      if (closing || (generation !== stopGeneration && !poll && !stop)) throw new Error("Cancelled by stop");
      await post(ep, msg);
    } catch (err) {
      if (!closing && msg.id !== undefined) sendRpcError(msg.id, "Forge MCP: " + err.message);
    }
  };
  // Long polls and emergency stop must never queue behind each other. Ordinary writes remain ordered.
  if (stop) void run();
  else if (poll) void initialized.then(run);
  else {
    serial = serial.then(run);
    if (msg.method === "initialize") initialized = serial;
  }
});

let reconnect = null;
let reconnectKey = null;
function ensureSession(ep) {
  if (!reconnect || reconnectKey !== ep.key) {
    reconnectKey = ep.key;
    const p = post(ep, lastInitialize, true).finally(() => {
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
