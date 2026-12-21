import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const homeDir = process.env.GEMINI_OVO_FORGE_HOME?.trim() || path.join(os.homedir(), ".gemini-ovo-forge");
const endpointPath = path.join(homeDir, "runtime-endpoint.json");
const tokenPaths = [path.join(homeDir, "mcp-token"), path.join(homeDir, "token")];

let sessionId = null;
let lastEndpointKey = null;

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
  const key = `${ep.instance_id || ""}|${url}`;
  if (key !== lastEndpointKey) {
    sessionId = null;
    lastEndpointKey = key;
  }
  return { url, token };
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

async function forward(rawLine) {
  const trimmed = rawLine.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return sendRpcError(null, "Invalid JSON received on stdio", -32700);
  }
  const hasId = msg && Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
  let ep;
  try {
    ep = readEndpoint();
  } catch (err) {
    if (hasId) sendRpcError(msg.id, err.message);
    return;
  }
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${ep.token}`,
  };
  if (sessionId) headers["MCP-Session-Id"] = sessionId;

  try {
    const res = await fetch(ep.url, { method: "POST", headers, body: JSON.stringify(msg) });
    const nextSid = res.headers.get("mcp-session-id");
    if (nextSid) sessionId = nextSid;
    if (res.status === 202 || res.status === 204) return;
    const text = await res.text();
    if (!text.trim()) return;
    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    if (contentType.includes("text/event-stream")) {
      emitSse(text);
      return;
    }
    const parsed = JSON.parse(text);
    if (!res.ok && !parsed.jsonrpc && hasId) {
      return sendRpcError(msg.id, `HTTP ${res.status}: ${parsed.message || parsed.error_code || text}`);
    }
    sendLine(parsed);
  } catch (err) {
    if (hasId) {
      sendRpcError(msg.id, `GeminiOVO Forge MCP endpoint unreachable (${ep.url}). Start Minecraft 1.20.1 and open a world. Details: ${err.message}`);
    }
  }
}

async function releaseSession() {
  if (!sessionId) return;
  try {
    const ep = readEndpoint();
    await fetch(ep.url, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ep.token}`, "MCP-Session-Id": sessionId },
    });
  } catch {
    // Best-effort cleanup on exit
  }
}

let queue = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  queue = queue.then(() => forward(line));
});
const shutdown = () => {
  queue.finally(async () => {
    await releaseSession();
    process.exit(0);
  });
};
rl.on("close", shutdown);
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
