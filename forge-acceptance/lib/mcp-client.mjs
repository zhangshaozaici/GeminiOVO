// Native Node.js MCP Streamable HTTP (2025-11-25) black-box client & raw security probe.
// Zero external dependencies.
import http from 'node:http';
import { readFileSync } from 'node:fs';

export function loadEndpointFile(endpointPath) {
  const raw = readFileSync(endpointPath, 'utf8');
  const data = JSON.parse(raw);
  return data;
}

export function rawHttpRequest({
  host = '127.0.0.1',
  port,
  path = '/mcp',
  method = 'POST',
  headers = {},
  body = null,
  timeoutMs = 15000,
}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : (typeof body === 'string' ? Buffer.from(body, 'utf8') : body);
    const reqHeaders = { ...headers };
    if (payload && !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')) {
      reqHeaders['Content-Length'] = String(payload.length);
    }

    const req = http.request(
      {
        hostname: host,
        port,
        path,
        method,
        headers: reqHeaders,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text,
          });
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`HTTP timeout after ${timeoutMs}ms on ${method} ${path}`));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function parseJsonRpcResponse(res) {
  const ct = String(res.headers['content-type'] ?? '').toLowerCase();
  if (ct.includes('text/event-stream')) {
    const dataLines = res.text
      .replace(/\r\n/g, '\n')
      .split('\n\n')
      .map((block) =>
        block
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trim())
          .join('\n')
      )
      .filter(Boolean);
    if (dataLines.length === 0) return null;
    return JSON.parse(dataLines[dataLines.length - 1]);
  }
  if (!res.text.trim()) return null;
  return JSON.parse(res.text);
}

export function extractToolPayload(rpcResponse) {
  if (!rpcResponse) {
    return { ok: false, error_code: 'EMPTY_RESPONSE', message: 'Empty MCP response' };
  }
  if (rpcResponse.error) {
    const data = rpcResponse.error.data ?? {};
    return {
      ok: false,
      isError: true,
      error_code: data.error_code ?? rpcResponse.error.code ?? 'JSONRPC_ERROR',
      message: rpcResponse.error.message ?? 'JSON-RPC error',
      raw: rpcResponse.error,
    };
  }
  const result = rpcResponse.result ?? {};
  let payload = result.structuredContent;
  if (payload == null && Array.isArray(result.content) && result.content.length > 0) {
    const firstText = result.content.find((c) => c.type === 'text')?.text;
    if (typeof firstText === 'string') {
      try {
        payload = JSON.parse(firstText);
      } catch {
        payload = { ok: !result.isError, text: firstText };
      }
    }
  }
  if (payload == null || typeof payload !== 'object') {
    payload = { ok: !result.isError };
  }
  if (result.isError && payload.ok !== false) {
    payload = { ...payload, ok: false, isError: true };
  }
  return payload;
}

export class McpClient {
  constructor(endpoint) {
    const parsed = new URL(endpoint.url);
    this.host = parsed.hostname;
    this.port = Number(parsed.port || endpoint.port);
    this.path = parsed.pathname || '/mcp';
    this.token = endpoint.token;
    this.sessionId = null;
    this.nextId = 1;
    this.roundtrips = 0;
  }

  async sendRpc(method, params, { isNotification = false, timeoutMs = 30000 } = {}) {
    const body = isNotification
      ? { jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }
      : { jsonrpc: '2.0', id: this.nextId++, method, ...(params !== undefined ? { params } : {}) };

    const headers = {
      'Host': `${this.host}:${this.port}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      'Authorization': `Bearer ${this.token}`,
    };
    if (this.sessionId) {
      headers['MCP-Session-Id'] = this.sessionId;
    }

    this.roundtrips += 1;
    const res = await rawHttpRequest({
      host: this.host,
      port: this.port,
      path: this.path,
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      timeoutMs,
    });

    const sid = res.headers['mcp-session-id'];
    if (typeof sid === 'string' && sid.trim()) {
      this.sessionId = sid.trim();
    }

    let parsed = null;
    try {
      parsed = parseJsonRpcResponse(res);
    } catch {
      parsed = null;
    }
    return { status: res.status, headers: res.headers, text: res.text, rpc: parsed };
  }

  async initialize(clientName = 'geminiovo-acceptance-auditor') {
    const initRes = await this.sendRpc('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: clientName, version: '1.0.0' },
    });
    if (initRes.status !== 200 || !initRes.rpc || initRes.rpc.error) {
      return initRes;
    }
    if (this.sessionId) {
      await this.sendRpc('notifications/initialized', {}, { isNotification: true });
    }
    return initRes;
  }

  async listTools() {
    const res = await this.sendRpc('tools/list', {});
    if (res.status !== 200 || !res.rpc?.result?.tools) {
      throw new Error(`tools/list failed (HTTP ${res.status}): ${res.text}`);
    }
    return res.rpc.result.tools;
  }

  async callToolRaw(name, args = {}, { timeoutMs = 30000 } = {}) {
    const res = await this.sendRpc('tools/call', { name, arguments: args }, { timeoutMs });
    return {
      status: res.status,
      headers: res.headers,
      rpc: res.rpc,
      payload: extractToolPayload(res.rpc),
      text: res.text,
    };
  }

  async callTool(name, args = {}, { timeoutMs = 30000 } = {}) {
    const res = await this.callToolRaw(name, args, { timeoutMs });
    if (res.status !== 200) {
      throw new Error(`MCP tool '${name}' returned HTTP ${res.status}: ${res.text}`);
    }
    if (res.payload?.ok === false) {
      const err = new Error(`MCP tool '${name}' failed [${res.payload.error_code}]: ${res.payload.message ?? res.text}`);
      err.errorCode = res.payload.error_code;
      err.payload = res.payload;
      throw err;
    }
    return res.payload;
  }

  async closeSession() {
    if (!this.sessionId) return { status: 204 };
    const sid = this.sessionId;
    this.sessionId = null;
    return rawHttpRequest({
      host: this.host,
      port: this.port,
      path: this.path,
      method: 'DELETE',
      headers: {
        'Host': `${this.host}:${this.port}`,
        'Authorization': `Bearer ${this.token}`,
        'MCP-Session-Id': sid,
      },
    });
  }
}

export const TERMINAL_JOB_STATUSES = new Set([
  'completed',
  'failed',
  'paused',
  'blocked',
  'stopped',
  'invalidated',
]);

export async function waitForJobSettled(client, query, { timeoutMs = 30000, pollMs = 150 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await client.callTool('plan_query', query);
    if (TERMINAL_JOB_STATUSES.has(last.status)) {
      return last;
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new Error(`Timed out waiting for plan ${JSON.stringify(query)} to settle; last=${JSON.stringify(last)}`);
}

export async function waitUntil(fn, { timeoutMs = 15000, pollMs = 100, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}
