import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { API_VERSION, PROTOCOL_VERSION, LIMITS, ContractError, ERROR_CODES as E, getMcpTool } from '../contracts/index.js';

const apiHint='Reconnect the MCP session and check references/api-index.md.';
const receiptOutcomes=new Set(['terminal_delivered','running_delivered','owner_query_woken','canceled_before_flush','write_error']);
function extractSocketErrorCode(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as { code?: unknown; cause?: { code?: unknown; errors?: unknown } };
  if (typeof e.code === 'string') return e.code;
  if (typeof e.cause?.code === 'string') return e.cause.code;
  if (Array.isArray(e.cause?.errors)) {
    const inner = e.cause.errors.find(
      (item): item is { code: string } => Boolean(item && typeof item === 'object' && typeof (item as { code?: unknown }).code === 'string')
    );
    if (inner) return inner.code;
  }
  return null;
}

const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_SERVER_HEARTBEAT_MS = 30_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 45_000;
const MAX_CACHED_FULL_STATES = 4;

export type LoopbackClientHost = '127.0.0.1' | '::1' | 'localhost';

export function normalizeLoopbackClientHost(host: unknown): LoopbackClientHost | null {
  if (typeof host !== 'string') return null;
  const normalized = host.trim().toLowerCase();
  if (normalized === '127.0.0.1' || normalized === '::ffff:127.0.0.1' || normalized === '[::ffff:127.0.0.1]') {
    return '127.0.0.1';
  }
  if (normalized === '::1' || normalized === '[::1]') {
    return '::1';
  }
  if (normalized === 'localhost') {
    return 'localhost';
  }
  return null;
}

export function formatLoopbackClientHostHeader(host: string, port: number): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]:${port}` : `${host}:${port}`;
}

export function formatLoopbackClientBaseUrl(host: string, port: number): string {
  return `http://${formatLoopbackClientHostHeader(host, port)}`;
}

export interface DiagnosticStream {
  write: (chunk: string) => unknown;
}

export interface DeliveredReceipt {
  daemon_instance_id: string;
  job_id: string;
  final_event_seq: number;
  detail?: { state?: unknown; effects?: unknown };
}

export interface StateAckRecord {
  sessionGen: number;
  daemonInstanceId: string;
  epoch: number;
  rev: number;
  anchorRev: number;
  source: string | null;
}

export interface StateAckInput {
  daemonInstanceId: string;
  epoch: number;
  rev: number;
  anchorRev: number;
  isDelta?: boolean;
  source?: string | null;
}

export interface BridgeTimingInput {
  seq?: number;
  flushMs?: number;
  e2eMs?: number;
  tool?: string | null;
  jobId?: string | null;
  requestId?: string | null;
  isError?: boolean;
  instance?: string | null;
}

export interface BridgeTimingSample {
  seq: number;
  flush_ms?: number;
  e2e_ms?: number;
  tool?: string;
  job_id?: string;
  request_id?: string;
  is_error?: boolean;
}

export interface StdioMetricsBatch {
  frames: number;
  chars: number;
  bytes: number;
  receipt_source?: string;
  receipt_outcomes?: Record<string, number>;
  bridge_timing?: {
    source: string;
    samples: BridgeTimingSample[];
    flush_ms?: number;
    e2e_ms?: number;
    last_job_id?: string;
    last_request_id?: string;
  };
}

export interface CompactEnvelope {
  anchor_rev?: number;
  [key: string]: unknown;
}

export interface DaemonCallOptions {
  signal?: AbortSignal;
  onAttachment?: (gen: number, instance: string | null) => void;
  onEnvelope?: (envelope: CompactEnvelope) => void;
}

export interface DaemonMetricsOptions extends DaemonCallOptions {
  format?: string;
}

interface AttachStreamResponse {
  headers?: { get?: (name: string) => string | null };
  body?: {
    [Symbol.asyncIterator]?: () => AsyncIterator<unknown>;
    cancel?: () => Promise<unknown>;
  } | null;
}

interface AttachResult {
  attachment: AttachStreamResponse;
  token: string | null;
  instance: string | null;
}

interface ChallengeResponse {
  protocol_version?: unknown;
  api_version?: unknown;
  server_nonce?: unknown;
  proof?: unknown;
  daemon_instance_id?: unknown;
}

interface DaemonErrorLike {
  code?: unknown;
  message?: unknown;
  details?: { reason?: unknown };
  fromDaemon?: boolean;
}

function asDaemonError(err: unknown): DaemonErrorLike {
  return err && typeof err === 'object' ? (err as DaemonErrorLike) : {};
}

export class DaemonClient {
  host: LoopbackClientHost;
  port: number;
  hostHeader: string;
  base: string;
  secret: string;
  versions: { protocol_version: string; api_version: string };
  ensureDaemon: (() => Promise<unknown>) | undefined;
  diagnostics: DiagnosticStream | null;
  _hasExplicitAttachRetryMs: boolean;
  attachRetryMs: number;
  handshakeTimeoutMs: number;
  heartbeatIntervalMs: number;
  attachIdleTimeoutMs: number | null;
  requestTimeoutMs: number;
  desktopCompact: boolean;
  token: string | null;
  opening: Promise<void> | null;
  handshakeAbort: AbortController | null;
  sessionGen: number;
  daemonInstanceId: string | null;
  lifetime: AbortController | null;
  attachment: AttachStreamResponse | null;
  _heartbeatTimer: ReturnType<typeof setInterval> | null;
  _heartbeatInFlight: boolean;
  deliveredReceipts: DeliveredReceipt[];
  deliveredQuerySeqs: Set<number>;
  private _confirmedReceipts: Set<string>;
  private _confirmedQuerySeqs: Set<number>;
  stateAck: StateAckRecord | null;
  cachedFullStates: Map<string, string>;
  pendingStdio: { frames: number; chars: number; bytes: number };
  receiptSource: string;
  receiptTotals: Record<string, number>;
  receiptDirty: boolean;
  bridgeTimingSeq: number;
  pendingBridgeTiming: BridgeTimingSample[];
  lastBridgeJobId: string | null;
  lastBridgeRequestId: string | null;
  dispatchedKeys: Map<string, string | null>;
  closed: boolean;

  constructor({
    host = LIMITS.DEFAULT_DAEMON_HOST,
    port = LIMITS.DEFAULT_DAEMON_PORT,
    secret,
    protocolVersion = PROTOCOL_VERSION,
    apiVersion = API_VERSION,
    ensureDaemon,
    diagnostics = process.stderr,
    attachRetryMs,
    handshakeTimeoutMs = 5000,
    heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
    attachIdleTimeoutMs,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    desktopCompact = false,
  }: {
    host?: string;
    port?: number;
    secret?: string;
    protocolVersion?: string;
    apiVersion?: string;
    ensureDaemon?: () => Promise<unknown>;
    diagnostics?: DiagnosticStream | null;
    attachRetryMs?: number;
    handshakeTimeoutMs?: number;
    heartbeatIntervalMs?: number;
    attachIdleTimeoutMs?: number;
    requestTimeoutMs?: number;
    desktopCompact?: boolean;
  } = {}) {
    const normalizedHost = normalizeLoopbackClientHost(host);
    if (!normalizedHost || !secret) throw new TypeError('A loopback address and shared secret are required.');
    this.host = normalizedHost;
    this.port = port;
    this.hostHeader = formatLoopbackClientHostHeader(normalizedHost, port);
    this.base = formatLoopbackClientBaseUrl(normalizedHost, port);
    this.secret = secret;
    this.versions = { protocol_version: protocolVersion, api_version: apiVersion };
    this.ensureDaemon = ensureDaemon;
    this.diagnostics = diagnostics ?? null;
    this._hasExplicitAttachRetryMs = attachRetryMs !== undefined;
    this.attachRetryMs = attachRetryMs ?? 4000;
    this.handshakeTimeoutMs = handshakeTimeoutMs;
    this.heartbeatIntervalMs = Number.isFinite(heartbeatIntervalMs) && heartbeatIntervalMs >= 0
      ? heartbeatIntervalMs
      : DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.attachIdleTimeoutMs =
      typeof attachIdleTimeoutMs === 'number' && Number.isFinite(attachIdleTimeoutMs) && attachIdleTimeoutMs > 0
        ? attachIdleTimeoutMs
        : null;
    this.requestTimeoutMs = Number.isFinite(requestTimeoutMs) && requestTimeoutMs >= 0
      ? requestTimeoutMs
      : DEFAULT_REQUEST_TIMEOUT_MS;
    this.desktopCompact = Boolean(desktopCompact);
    this.token = null;
    this.opening = null;
    this.handshakeAbort = null;
    this.sessionGen = 0;
    this.daemonInstanceId = null;
    this.lifetime = this.attachment = null;
    this._heartbeatTimer = null;
    this._heartbeatInFlight = false;
    this.deliveredReceipts = [];
    this.deliveredQuerySeqs = new Set();
    this._confirmedReceipts = new Set();
    this._confirmedQuerySeqs = new Set();
    this.stateAck = null;
    this.cachedFullStates = new Map();
    this.pendingStdio = { frames: 0, chars: 0, bytes: 0 };
    this.receiptSource = randomBytes(16).toString('hex');
    this.receiptTotals = {};
    this.receiptDirty = false;
    this.bridgeTimingSeq = 0;
    this.pendingBridgeTiming = [];
    this.lastBridgeJobId = null;
    this.lastBridgeRequestId = null;
    this.dispatchedKeys = new Map();
    this.closed = false;
  }

  _emitDiagnostic(event: string, fields: Record<string, unknown> = {}): void {
    if (!this.diagnostics || typeof this.diagnostics.write !== 'function') return;
    const payload = {
      ts: new Date().toISOString(),
      component: 'bridge_client',
      event,
      daemonInstanceId: this.daemonInstanceId ?? null,
      sessionGen: this.sessionGen,
      ...fields,
    };
    try {
      this.diagnostics.write(JSON.stringify(payload) + '\n');
    } catch {
      // Never fail client requests on diagnostic stderr write errors.
    }
  }

  cacheFullState(epoch: number, rev: number, runtimeState: string): void {
    if (
      this.closed ||
      !Number.isSafeInteger(epoch) ||
      epoch < 0 ||
      !Number.isSafeInteger(rev) ||
      rev < 1 ||
      typeof runtimeState !== 'string' ||
      !runtimeState.length
    ) {
      return;
    }
    const key = `${epoch}:${rev}`;
    if (this.cachedFullStates.has(key)) this.cachedFullStates.delete(key);
    this.cachedFullStates.set(key, runtimeState);
    while (this.cachedFullStates.size > MAX_CACHED_FULL_STATES) {
      const oldest = this.cachedFullStates.keys().next().value;
      if (oldest === undefined) break;
      this.cachedFullStates.delete(oldest);
    }
  }

  getCachedFullState(epoch: number, rev: number): string | null {
    if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(rev)) return null;
    return this.cachedFullStates.get(`${epoch}:${rev}`) ?? null;
  }

  _stopHeartbeat(): void {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    this._heartbeatInFlight = false;
  }

  _startHeartbeat(gen: number): void {
    this._stopHeartbeat();
    if (this.closed || !Number.isFinite(this.heartbeatIntervalMs) || this.heartbeatIntervalMs <= 0) return;
    this._heartbeatTimer = setInterval(() => {
      if (this.closed || !this.token || gen !== this.sessionGen) {
        this._stopHeartbeat();
        return;
      }
      if (this._heartbeatInFlight) return;
      this._heartbeatInFlight = true;
      const hbAc = new AbortController();
      const hbTimer = setTimeout(() => {
        const err = new Error('Heartbeat request timed out');
        err.name = 'TimeoutError';
        hbAc.abort(err);
      }, Math.min(5_000, this.handshakeTimeoutMs));
      hbTimer.unref?.();
      const hbSignal = this.lifetime ? AbortSignal.any([this.lifetime.signal, hbAc.signal]) : hbAc.signal;
      void this.post('/heartbeat', {}, hbSignal)
        .catch(() => {})
        .finally(() => {
          clearTimeout(hbTimer);
          this._heartbeatInFlight = false;
        });
    }, this.heartbeatIntervalMs);
    this._heartbeatTimer.unref?.();
  }

  _resolveAttachIdleTimeoutMs(attachment: { headers?: { get?: (name: string) => string | null } } | null): number {
    if (this.attachIdleTimeoutMs !== null) return this.attachIdleTimeoutMs;
    const rawHeader = attachment?.headers?.get?.('X-Gemini-Heartbeat-Ms');
    const parsed = rawHeader != null ? Number(rawHeader) : NaN;
    const serverHeartbeatMs = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_SERVER_HEARTBEAT_MS;
    return Math.max(5_000, Math.ceil(serverHeartbeatMs * 2.5));
  }

  _resolveRequestTimeoutMs(path: string, data: Record<string, unknown> | null | undefined): number {
    if (path !== '/call' && path !== '/metrics') return 0;
    const args = data?.args && typeof data.args === 'object' ? (data.args as Record<string, unknown>) : null;
    const rawWaitS = args?.wait_s;
    const waitS = typeof rawWaitS === 'number' && Number.isFinite(rawWaitS) && rawWaitS > 0 ? rawWaitS : 0;
    const waitBudgetMs = waitS > 0 ? waitS * 1000 + 30_000 : 0;
    return Math.max(this.requestTimeoutMs, waitBudgetMs);
  }

  async post(path: '/attach', data: Record<string, unknown>, signal?: AbortSignal): Promise<AttachResult>;
  async post(path: string, data: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>>;
  async post(path: string, data: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown> | AttachResult> {
    let effectiveSignal = signal;
    let reqTimer: ReturnType<typeof setTimeout> | undefined;
    const reqTimeoutMs = this._resolveRequestTimeoutMs(String(path), data);
    if (Number.isFinite(reqTimeoutMs) && reqTimeoutMs > 0) {
      const timeoutAc = new AbortController();
      reqTimer = setTimeout(() => {
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        timeoutAc.abort(err);
      }, reqTimeoutMs);
      reqTimer.unref?.();
      effectiveSignal = signal ? AbortSignal.any([signal, timeoutAc.signal]) : timeoutAc.signal;
    }

    try {
      let response: Response;
      try {
        response = await fetch(this.base + path, {
          method: 'POST',
          redirect: 'error',
          signal: effectiveSignal,
          headers: {
            'Content-Type': 'application/json',
            Host: this.hostHeader,
            ...(this.token && { Authorization: 'Bearer ' + this.token }),
          },
          body: JSON.stringify(data),
        });
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const errName = err instanceof Error ? err.name : undefined;
        const abortReasonName = effectiveSignal?.reason && typeof effectiveSignal.reason === 'object'
          ? (effectiveSignal.reason as { name?: unknown }).name
          : undefined;
        if (effectiveSignal?.aborted) {
          const isTimeout = abortReasonName === 'TimeoutError' || errName === 'TimeoutError';
          throw new ContractError(
            isTimeout ? E.TIMEOUT : E.INTERRUPTED,
            isTimeout ? 'Daemon request timed out.' : 'Daemon request canceled.',
            { hint: errMsg }
          );
        }
        const reason = extractSocketErrorCode(err);
        throw new ContractError(
          E.NOT_CONNECTED,
          'Cannot reach the local GeminiOVO Daemon at ' + this.base,
          { ...(reason ? { details: { reason } } : {}), hint: errMsg }
        );
      }

      if (path === '/attach' && response.ok) {
        return { attachment:response, token:response.headers.get('X-Gemini-Session'),
          instance:response.headers.get('X-Gemini-Instance') };
      }

      let result: unknown;
      try {
        result = await response.json();
      } catch (err: unknown) {
        const errName = err instanceof Error ? err.name : undefined;
        const abortReasonName = effectiveSignal?.reason && typeof effectiveSignal.reason === 'object'
          ? (effectiveSignal.reason as { name?: unknown }).name
          : undefined;
        if (effectiveSignal?.aborted) {
          const isTimeout = abortReasonName === 'TimeoutError' || errName === 'TimeoutError';
          throw new ContractError(
            isTimeout ? E.TIMEOUT : E.INTERRUPTED,
            isTimeout ? 'Daemon request timed out.' : 'Daemon request canceled.'
          );
        }
        if (!(err instanceof SyntaxError)) throw new ContractError(E.NOT_CONNECTED,'Lost the private Daemon response.');
        throw new ContractError(
          E.AUTH_FAILED,
          'Unexpected non-GeminiOVO HTTP service on ' + this.base,
          { details: { status: response.status, reason: 'NON_JSON_HTTP' } }
        );
      }

      const resultObj = result && typeof result === 'object' ? (result as Record<string, unknown>) : null;
      if (!response.ok) {
        const e = resultObj?.error && typeof resultObj.error === 'object'
          ? (resultObj.error as Record<string, unknown>)
          : null;
        if (!e || typeof e.code !== 'string') {
          throw new ContractError(
            E.AUTH_FAILED,
            'Unexpected HTTP response from ' + this.base,
            { details: { status: response.status, reason: 'NON_DAEMON_JSON' } }
          );
        }
        const error = Object.assign(
          new ContractError(
            e.code,
            typeof e.message === 'string' ? e.message : 'Daemon rejected request.',
            {
              ...e,
              ...(resultObj?.retryable === true ? { retryable: true } : {}),
              ...(e.code === E.API_UNKNOWN ? { hint: apiHint } : {}),
            }
          ),
          { fromDaemon: true }
        );
        throw error;
      }
      return (resultObj ?? {}) as Record<string, unknown>;
    } finally {
      if (reqTimer) clearTimeout(reqTimer);
    }
  }

  attach({ allowAutostart = true } = {}) {
    if (this.closed) throw new ContractError(E.NOT_CONNECTED, 'Bridge has detached.');
    if (this.token) return Promise.resolve();
    if (this.opening) return this.opening;
    const gen = ++this.sessionGen;
    const handshake = new AbortController();
    this.handshakeAbort = handshake;
    this.stateAck = null;
    this.opening = (async () => {
      let deadline = Date.now() + this.attachRetryMs;
      let ensured = false, retriedSocket = false;
      let c = '';
      let res: ChallengeResponse;

      let attached: AttachResult;
      while (true) {
        while (true) {
          if (this.closed || handshake.signal.aborted) {
            throw new ContractError(E.NOT_CONNECTED, 'Bridge has detached.');
          }
          c = randomBytes(32).toString('hex');
          try {
            const reqSignal = AbortSignal.any([handshake.signal, AbortSignal.timeout(this.handshakeTimeoutMs)]);
            res = await this.post('/challenge', { ...this.versions, client_nonce: c }, reqSignal);
            break;
          } catch (err: unknown) {
            if (this.closed || handshake.signal.aborted) {
              throw new ContractError(E.NOT_CONNECTED, 'Bridge has detached.');
            }
            const errObj = asDaemonError(err);
            const errReason = typeof errObj.details?.reason === 'string' ? errObj.details.reason : '';
            // A restart can leave one pooled HTTP socket pointing at the old
            // listener. Only retry the nonce challenge, before any tool dispatch.
            if (!retriedSocket && errObj.code === E.NOT_CONNECTED &&
                ['UND_ERR_SOCKET', 'ECONNRESET', 'EPIPE'].includes(errReason)) {
              retriedSocket = true;
              continue;
            }
            if (errObj.code === E.NOT_CONNECTED && errReason === 'ECONNREFUSED') {
              if (allowAutostart && !ensured && typeof this.ensureDaemon === 'function') {
                ensured = true;
                const started = await this.ensureDaemon();
                if (this.closed || handshake.signal.aborted) {
                  throw new ContractError(E.NOT_CONNECTED, 'Bridge has detached.');
                }
                if (started === false) throw err;
                const postSpawnRetryMs = this._hasExplicitAttachRetryMs
                  ? this.attachRetryMs
                  : Math.max(this.attachRetryMs, 8000);
                deadline = Date.now() + postSpawnRetryMs;
                const initialBackoffMs = this._hasExplicitAttachRetryMs
                  ? Math.min(150, Math.max(0, this.attachRetryMs))
                  : 150;
                if (initialBackoffMs > 0) {
                  await delay(initialBackoffMs, undefined, { signal: handshake.signal }).catch(() => {});
                }
                if (this.closed || handshake.signal.aborted) {
                  throw new ContractError(E.NOT_CONNECTED, 'Bridge has detached.');
                }
                continue;
              }
              if (ensured && !this.closed && !handshake.signal.aborted && Date.now() < deadline) {
                await delay(100, undefined, { signal: handshake.signal }).catch(() => {});
                continue;
              }
            }
            throw err;
          }
        }

        if (res.protocol_version !== this.versions.protocol_version || res.api_version !== this.versions.api_version) {
          throw new ContractError(E.VERSION_MISMATCH, 'Incompatible Daemon versions. Reinstall the plugin and restart the Daemon.');
        }
        const s = typeof res.server_nonce === 'string' ? res.server_nonce : '';
        const serverProof = typeof res.proof === 'string' ? res.proof : '';
        const proof = (role: string) =>
          createHmac('sha256', this.secret)
            .update([role, c, s, String(res.protocol_version), String(res.api_version)].join(':'))
            .digest('hex');
        if (
          !/^[a-f0-9]{64}$/.test(s) ||
          !/^[a-f0-9]{64}$/.test(serverProof) ||
          !timingSafeEqual(Buffer.from(serverProof), Buffer.from(proof('server')))
        ) {
          throw new ContractError(E.AUTH_FAILED, 'Local endpoint could not prove possession of the shared secret.');
        }
        if (this.closed || handshake.signal.aborted) {
          throw new ContractError(E.NOT_CONNECTED, 'Bridge has detached.');
        }
        this.lifetime = new AbortController();
        const attachTimeout = new AbortController();
        const attachTimer = setTimeout(() => {
          const err = new Error('The operation was aborted due to timeout');
          err.name = 'TimeoutError';
          attachTimeout.abort(err);
        }, this.handshakeTimeoutMs);
        attachTimer.unref?.();
        const attachSignal = AbortSignal.any([
          this.lifetime.signal,
          handshake.signal,
          attachTimeout.signal,
        ]);
        try {
          attached = await this.post(
            '/attach',
            { ...this.versions, client_nonce: c, server_nonce: s, proof: proof('client') },
            attachSignal
          );
          break;
        } catch (err: unknown) {
          const errCode = (err as { code?: unknown } | null)?.code;
          if (errCode === 'DAEMON_STARTING' && !this.closed && !handshake.signal.aborted && Date.now() < deadline) {
            await delay(100, undefined, { signal: handshake.signal }).catch(() => {});
            continue;
          }
          throw err;
        } finally {
          clearTimeout(attachTimer);
        }
      }
      const { token, instance, attachment } = attached;
      if (this.closed || handshake.signal.aborted || gen !== this.sessionGen) {
        attachment?.body?.cancel?.().catch(() => {});
        throw new ContractError(E.NOT_CONNECTED, 'Bridge has detached.');
      }
      if (!token || !/^[a-f0-9]{64}$/.test(token)) {
        attachment?.body?.cancel?.().catch(() => {});
        throw new ContractError(E.AUTH_FAILED, 'Invalid attachment.');
      }
      if (!instance || instance !== res.daemon_instance_id) {
        attachment?.body?.cancel?.().catch(() => {});
        throw new ContractError(E.VERSION_MISMATCH,
          'Attachment lacks a matching Daemon instance. Update the plugin and restart the Daemon.');
      }
      const prevInstance = this.daemonInstanceId;
      if (prevInstance && prevInstance!==instance) {
        this.receiptTotals={};
        this.receiptDirty=false;
        this.pendingBridgeTiming=[];
        this.lastBridgeJobId=null;
        this.lastBridgeRequestId=null;
        this.deliveredReceipts=[];
        this.deliveredQuerySeqs.clear();
        this._confirmedReceipts.clear();
        this._confirmedQuerySeqs.clear();
        this.cachedFullStates.clear();
      }
      this.daemonInstanceId = instance;
      this.attachment = attachment;
      this.token = token;
      this.stateAck = null;
      this.cachedFullStates.clear();
      if (gen > 1) {
        this._emitDiagnostic('reconnected', {
          request_id: this.lastBridgeRequestId ?? null,
          previousDaemonInstanceId: prevInstance,
          daemonInstanceId: instance,
          instanceChanged: Boolean(prevInstance && prevInstance !== instance),
        });
      }
      this._startHeartbeat(gen);
      void this.consume(attachment, gen);
    })().catch((err) => {
      if (!this.closed) {
        const errObj = err as { code?: unknown; details?: { reason?: unknown }; message?: unknown } | null;
        this._emitDiagnostic('handshake_failed', {
          request_id: this.lastBridgeRequestId ?? null,
          code: typeof errObj?.code === 'string' ? errObj.code : 'UNKNOWN',
          reason: typeof errObj?.details?.reason === 'string' ? errObj.details.reason : null,
          message: err instanceof Error ? err.message : String(err),
        });
      }
      this.invalidate(gen);
      throw err;
    }).finally(() => {
      if (this.handshakeAbort === handshake) this.handshakeAbort = null;
      this.opening = null;
    });
    return this.opening;
  }

  invalidate(gen: number, { preservePendingAcks = false }: { preservePendingAcks?: boolean } = {}): void {
    if (gen!==this.sessionGen) return;
    this._stopHeartbeat();
    this.lifetime?.abort();
    this.lifetime=this.token=this.attachment=null;
    if (!preservePendingAcks) {
      this.deliveredReceipts=[];
      this.deliveredQuerySeqs.clear();
      this._confirmedReceipts.clear();
      this._confirmedQuerySeqs.clear();
    }
    this.stateAck=null;
    this.cachedFullStates.clear();
  }

  markDelivered(receipt: DeliveredReceipt | Record<string, unknown> | null | undefined, attachGen: number): boolean {
    if (this.closed || !this.token || attachGen!==this.sessionGen) return false;
    if (!receipt || typeof receipt!=='object') return false;
    const { daemon_instance_id, job_id, final_event_seq, detail }=receipt as Record<string, unknown>;
    if (
      typeof daemon_instance_id!=='string' || !daemon_instance_id ||
      daemon_instance_id!==this.daemonInstanceId ||
      typeof job_id!=='string' || !job_id ||
      typeof final_event_seq!=='number' || !Number.isSafeInteger(final_event_seq) || final_event_seq<1
    ) {
      return false;
    }
    const key = `${daemon_instance_id}|${job_id}|${final_event_seq}`;
    if (this._confirmedReceipts.has(key)) return true;
    const exists=this.deliveredReceipts.some(
      r=>r.daemon_instance_id===daemon_instance_id && r.job_id===job_id && r.final_event_seq===final_event_seq
    );
    if (!exists) {
      this.deliveredReceipts.push({
        daemon_instance_id,
        job_id,
        final_event_seq,
        ...(detail && typeof detail === 'object' ? { detail: detail as { state?: unknown; effects?: unknown } } : {}),
      });
      if (this.deliveredReceipts.length>64) this.deliveredReceipts.shift();
    }
    return true;
  }

  markDeliveredQueries(seqs: Iterable<unknown>, attachGen: number): void {
    if (this.closed || !this.token || !this.daemonInstanceId || attachGen!==this.sessionGen) return;
    for (const seq of seqs) {
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq<1) continue;
      if (this._confirmedQuerySeqs.has(seq)) continue;
      this.deliveredQuerySeqs.add(seq);
      if (this.deliveredQuerySeqs.size>512) this.deliveredQuerySeqs.delete(Math.min(...this.deliveredQuerySeqs));
    }
  }

  markStateAck(ack: StateAckInput | Record<string, unknown> | null | undefined, attachGen: number): boolean {
    if (this.closed || !this.token || attachGen!==this.sessionGen) return false;
    if (!ack || typeof ack!=='object') return false;
    const { daemonInstanceId, epoch, rev, anchorRev, isDelta=false, source=null }=ack as Record<string, unknown>;
    if (
      typeof daemonInstanceId!=='string' || !daemonInstanceId ||
      daemonInstanceId!==this.daemonInstanceId ||
      typeof epoch!=='number' || !Number.isSafeInteger(epoch) || epoch<0 ||
      typeof rev!=='number' || !Number.isSafeInteger(rev) || rev<1 ||
      typeof anchorRev!=='number' || !Number.isSafeInteger(anchorRev) || anchorRev<1
    ) {
      return false;
    }
    const cur=this.stateAck;
    if (cur && cur.sessionGen===attachGen && cur.daemonInstanceId===daemonInstanceId) {
      if (epoch<cur.epoch) return false;
      if (epoch===cur.epoch && rev<cur.rev) return false;
      if (epoch===cur.epoch && rev===cur.rev && (isDelta || cur.anchorRev===rev)) return false;
    }
    this.stateAck={
      sessionGen:attachGen,
      daemonInstanceId,
      epoch,
      rev,
      anchorRev,
      source: typeof source === 'string' ? source : null,
    };
    return true;
  }

  recordStdioEmit({ frames=1, chars=0, bytes=0 }={}): void {
    if (this.closed) return;
    if (Number.isFinite(frames) && frames>0) this.pendingStdio.frames+=frames;
    if (Number.isFinite(chars) && chars>0) this.pendingStdio.chars+=chars;
    if (Number.isFinite(bytes) && bytes>0) this.pendingStdio.bytes+=bytes;
  }

  recordReceiptOutcome(outcome: string, instance: string | null = this.daemonInstanceId): void {
    if (this.closed || !this.daemonInstanceId || instance!==this.daemonInstanceId || !receiptOutcomes.has(outcome)) return;
    this.receiptTotals[outcome]=(this.receiptTotals[outcome]??0)+1;
    this.receiptDirty=true;
  }

  recordBridgeTiming({
    seq,
    flushMs,
    e2eMs,
    tool = null,
    jobId = null,
    requestId = null,
    isError = false,
    instance = this.daemonInstanceId,
  }: BridgeTimingInput = {}): void {
    if (this.closed || !this.daemonInstanceId || instance !== this.daemonInstanceId) return;
    const resolvedE2e = typeof e2eMs === 'number' && Number.isFinite(e2eMs) && e2eMs >= 0 ? e2eMs : null;
    const resolvedFlush = typeof flushMs === 'number' && Number.isFinite(flushMs) && flushMs >= 0 ? flushMs : null;
    if (resolvedE2e === null && resolvedFlush === null) return;
    const resolvedSeq = typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 1
      ? (this.bridgeTimingSeq = Math.max(this.bridgeTimingSeq, seq))
      : ++this.bridgeTimingSeq;
    const sample: BridgeTimingSample = {
      seq: resolvedSeq,
      ...(resolvedFlush !== null ? { flush_ms: Number(resolvedFlush.toFixed(3)) } : {}),
      ...(resolvedE2e !== null ? { e2e_ms: Number(resolvedE2e.toFixed(3)) } : {}),
      ...(typeof tool === 'string' && tool.length > 0 ? { tool } : {}),
      ...(typeof jobId === 'string' && jobId.length > 0 ? { job_id: jobId } : {}),
      ...(typeof requestId === 'string' && requestId.length > 0 ? { request_id: requestId } : {}),
      ...(isError ? { is_error: true } : {}),
    };
    if (sample.job_id) this.lastBridgeJobId = sample.job_id;
    if (sample.request_id) this.lastBridgeRequestId = sample.request_id;
    this.pendingBridgeTiming.push(sample);
    if (this.pendingBridgeTiming.length > 128) this.pendingBridgeTiming.shift();
  }

  takeStdioMetrics(): StdioMetricsBatch | null {
    const batch: StdioMetricsBatch = { ...this.pendingStdio };
    const hasTiming=this.pendingBridgeTiming.length>0;
    if (!batch.frames && !batch.chars && !batch.bytes && !this.receiptDirty && !hasTiming) return null;
    this.pendingStdio={frames:0,chars:0,bytes:0};
    if (this.receiptDirty) {
      batch.receipt_source=this.receiptSource;
      batch.receipt_outcomes={...this.receiptTotals};
      this.receiptDirty=false;
    }
    if (hasTiming) {
      const samples=this.pendingBridgeTiming;
      this.pendingBridgeTiming=[];
      const lastSample=samples[samples.length-1];
      batch.bridge_timing={
        source:this.receiptSource,
        samples,
        ...(lastSample.flush_ms!==undefined ? { flush_ms:lastSample.flush_ms } : {}),
        ...(lastSample.e2e_ms!==undefined ? { e2e_ms:lastSample.e2e_ms } : {}),
        ...(this.lastBridgeJobId ? { last_job_id:this.lastBridgeJobId } : {}),
        ...(this.lastBridgeRequestId ? { last_request_id:this.lastBridgeRequestId } : {}),
      };
    }
    return batch;
  }

  async consume(attachment: AttachStreamResponse | null, gen: number): Promise<void> {
    const body = attachment?.body;
    if (!body || typeof body[Symbol.asyncIterator] !== 'function') {
      this.invalidate(gen);
      return;
    }
    const idleTimeoutMs = this._resolveAttachIdleTimeoutMs(attachment);
    const iter = body[Symbol.asyncIterator]!();
    let lostReason: string | null = null;
    try {
      while (!this.closed && gen === this.sessionGen) {
        const nextPromise = iter.next();
        let step: IteratorResult<unknown>;
        if (Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          let timedOut = false;
          const timeoutPromise = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              reject(new ContractError(E.TIMEOUT, 'Attachment heartbeat stream timed out.'));
            }, idleTimeoutMs);
            timer.unref?.();
          });
          try {
            step = await Promise.race([nextPromise, timeoutPromise]);
          } catch (err) {
            if (timedOut) {
              nextPromise.catch(() => {});
              body.cancel?.().catch?.(() => {});
              iter.return?.().catch?.(() => {});
            }
            throw err;
          } finally {
            if (timer) clearTimeout(timer);
          }
        } else {
          step = await nextPromise;
        }
        if (step.done) {
          lostReason = 'eof';
          break;
        }
      }
    } catch (err) {
      lostReason = err instanceof Error ? err.message : 'stream_error';
      /* reset, idle timeout, and EOF all end this generation */
    } finally {
      if (!this.closed && gen === this.sessionGen && lostReason !== null) {
        this._emitDiagnostic('attach_stream_lost', {
          request_id: this.lastBridgeRequestId ?? null,
          reason: lostReason,
        });
      }
      this.invalidate(gen, { preservePendingAcks: !this.closed });
    }
  }

  _rememberDispatchedKey(requestId: string, instanceId: string | null): void {
    if (this.dispatchedKeys.has(requestId)) return;
    this.dispatchedKeys.set(requestId, instanceId);
    if (this.dispatchedKeys.size > 512) {
      this.dispatchedKeys.delete(this.dispatchedKeys.keys().next().value!);
    }
  }

  async _postAuthenticated(path: string, data: Record<string, unknown>, { signal, onAttachment, onEnvelope }: DaemonCallOptions = {}): Promise<Record<string, unknown>> {
    const name = typeof data.name === 'string' ? data.name : '';
    const args = data.args && typeof data.args === 'object' ? (data.args as Record<string, unknown>) : undefined;
    const action = typeof args?.action === 'string' ? args.action : '';
    const isReadOnlyMemory = name === 'memory' && (
      ['recall', 'world_get', 'project_status', 'knowledge_search'].includes(action) ||
      (action === 'commitments' && (!args?.op || args.op === 'list')) || (action === 'protection' && (!args?.op || args.op === 'list' || args.op === 'pending'))
    );
    const isReadOnlyBlueprint = name === 'blueprint' && ['list', 'inspect', 'materials'].includes(action);
    const read = path === '/metrics' || name === 'status' || name === 'get_events' || isReadOnlyMemory || isReadOnlyBlueprint;
    const targetlessStop = name === 'stop' && args?.job_id === undefined && args?.plan_id === undefined;
    const keyId =
      path === '/call' && (name === 'say' || name === 'run_script') &&
      typeof args?.request_id === 'string' && args.request_id.length > 0
        ? args.request_id
        : null;
    let previous = this.daemonInstanceId;
    let lastLostErr: unknown = null;
    for (let attempt = 0; ; attempt++) {
      try {
        await this.attach({ allowAutostart: !lastLostErr });
      } catch (attachErr) {
        throw lastLostErr ?? attachErr;
      }
      const gen = this.sessionGen, instance = this.daemonInstanceId;
      const firstInstance = keyId ? this.dispatchedKeys.get(keyId) : undefined;
      if (!read && ((previous && previous !== instance) || (firstInstance && firstInstance !== instance))) {
        const priorInstance = firstInstance ?? previous;
        throw new ContractError(keyId ? E.UNCONFIRMED_EFFECT : E.EPOCH_STALE, 'Daemon restarted; write was not replayed.', {
          details: {
            tool: name,
            request_id: args?.request_id,
            previous_daemon_instance_id: priorInstance,
            daemon_instance_id: instance,
            effects: 'unknown',
          },
          hint: 'Daemon restarted; inspect status() and runtime/game state before re-issuing write.',
        });
      }
      if (lastLostErr && targetlessStop) throw lastLostErr;
      previous = instance;
      let payload: Record<string, unknown> = data;
      const useCompact = path === '/call' && this.desktopCompact && (name === 'run_script' || name === 'get_events' || name === 'status');
      const useStateAck = path === '/call' && this.desktopCompact && (name === 'run_script' || name === 'get_events');
      const includeReceiptSource = path === '/call';
      const includeDelivered = path === '/call' && name === 'get_events' && this.deliveredReceipts.length > 0;
      const includeDeliveredQueries = path === '/call' && (name === 'run_script' || name === 'get_events') && this.deliveredQuerySeqs.size > 0;
      const stdioBatch = this.takeStdioMetrics();
      const sentReceipts = includeDelivered
        ? this.deliveredReceipts.map(({ daemon_instance_id, job_id, final_event_seq }) => ({
            daemon_instance_id,
            job_id,
            final_event_seq,
          }))
        : null;
      const sentQuerySeqs = includeDeliveredQueries ? [...this.deliveredQuerySeqs] : null;
      if (includeReceiptSource || useCompact || sentReceipts || sentQuerySeqs || stdioBatch) {
        payload = { ...data };
        if (includeReceiptSource) {
          payload._receipt_source = this.receiptSource;
        }
        if (sentReceipts) {
          payload._delivered = sentReceipts;
        }
        if (sentQuerySeqs) {
          payload._delivered_query_seqs = sentQuerySeqs;
        }
        if (useCompact) {
          payload._desktop_compact = true;
          if (useStateAck && args?.state_rev === undefined && args?.full_state !== true &&
              this.stateAck && this.stateAck.sessionGen === gen && this.stateAck.daemonInstanceId === instance) {
            payload._state_ack = {
              epoch: this.stateAck.epoch,
              rev: this.stateAck.rev,
              anchor_rev: this.stateAck.anchorRev,
            };
          }
        }
        if (stdioBatch) {
          payload._stdio_metrics = stdioBatch;
        }
      }
      const recordedNow = Boolean(keyId && !this.dispatchedKeys.has(keyId));
      if (keyId) this._rememberDispatchedKey(keyId, instance);
      try {
        const res = await this.post(path, payload, signal);
        if (keyId) this.dispatchedKeys.delete(keyId);
        // Trim locally buffered acknowledgements strictly after Daemon HTTP 200 confirmation on the same attachment.
        if (sentReceipts && this.sessionGen === gen && this.daemonInstanceId === instance) {
          const ackedSet = new Set(sentReceipts.map((r) => `${r.daemon_instance_id}|${r.job_id}|${r.final_event_seq}`));
          for (const key of ackedSet) {
            this._confirmedReceipts.add(key);
            if (this._confirmedReceipts.size > 512) {
              this._confirmedReceipts.delete(this._confirmedReceipts.values().next().value!);
            }
          }
          this.deliveredReceipts = this.deliveredReceipts.filter(
            (r) => !ackedSet.has(`${r.daemon_instance_id}|${r.job_id}|${r.final_event_seq}`),
          );
        }
        if (sentQuerySeqs && this.sessionGen === gen && this.daemonInstanceId === instance) {
          for (const seq of sentQuerySeqs) {
            this.deliveredQuerySeqs.delete(seq);
            this._confirmedQuerySeqs.add(seq);
            if (this._confirmedQuerySeqs.size > 512) {
              this._confirmedQuerySeqs.delete(this._confirmedQuerySeqs.values().next().value!);
            }
          }
        }
        if (res && typeof res === 'object' && '_compact_envelope' in res) {
          const { _compact_envelope: envelope, ...cleanRes } = res;
          if (envelope && typeof envelope === 'object') {
            onEnvelope?.(envelope as CompactEnvelope);
          }
          onAttachment?.(gen, instance);
          return cleanRes;
        }
        onAttachment?.(gen, instance);
        return res;
      } catch (err: unknown) {
        const errObj = asDaemonError(err);
        const errCode = typeof errObj.code === 'string' ? errObj.code : '';
        const errMsg = typeof errObj.message === 'string' ? errObj.message : '';
        if (stdioBatch) {
          if (stdioBatch.receipt_outcomes && this.daemonInstanceId===instance) this.receiptDirty=true;
          if (stdioBatch.bridge_timing?.samples?.length && this.daemonInstanceId===instance) {
            this.pendingBridgeTiming=[...stdioBatch.bridge_timing.samples,...this.pendingBridgeTiming].slice(-128);
          }
          this.pendingStdio.frames += stdioBatch.frames;
          this.pendingStdio.chars += stdioBatch.chars;
          this.pendingStdio.bytes += stdioBatch.bytes;
        }
        if (keyId && recordedNow) {
          const preExecFailure =
            (errCode === E.NOT_CONNECTED && errObj.details?.reason === 'ECONNREFUSED') ||
            (errObj.fromDaemon === true && ([
              E.AUTH_FAILED,
              E.BAD_ARGUMENT,
              E.API_UNKNOWN,
              E.POLICY_DENIED,
              E.CHEAT_DISABLED,
              E.BODY_BUSY,
              E.REQUEST_CONFLICT,
              E.NOT_CONNECTED,
            ] as string[]).includes(errCode));
          if (preExecFailure) this.dispatchedKeys.delete(keyId);
        }
        const lost = errCode === E.AUTH_FAILED || (!errObj.fromDaemon && errCode === E.NOT_CONNECTED) ||
          (errCode === E.INTERRUPTED && (!this.token || gen !== this.sessionGen || this.lifetime?.signal.aborted ||
            name === 'get_events' || errMsg.startsWith('Receipt transport closed')));
        if (!lost || signal?.aborted || this.closed) throw err;
        const willRetry = !attempt && !(!read && ['say', 'run_script'].includes(name) && !args?.request_id);
        this.invalidate(gen, { preservePendingAcks: willRetry });
        if (!willRetry) {
          throw err;
        }
        this._emitDiagnostic('reconnect_retry', {
          request_id: typeof args?.request_id === 'string' ? args.request_id : null,
          tool: name || null,
          path,
          code: errCode || null,
          daemonInstanceId: instance ?? null,
        });
        if (targetlessStop) lastLostErr = err;
      }
    }
  }

  async call(name: string, args: Record<string, unknown> = {}, options: DaemonCallOptions = {}): Promise<Record<string, unknown>> {
    if (!getMcpTool(name)) throw new ContractError(E.API_UNKNOWN, 'Unknown MCP tool.', {hint:apiHint});
    return this._postAuthenticated('/call', { name, args }, options);
  }

  metrics(options: DaemonMetricsOptions = {}): Promise<Record<string, unknown>> {
    const { format, ...reqOptions } = options ?? {};
    return this._postAuthenticated('/metrics', format ? { format } : {}, reqOptions);
  }

  async close(): Promise<void> {
    this.closed = true;
    this._stopHeartbeat();
    this.handshakeAbort?.abort();
    await this.opening?.catch(() => {});
    try {
      if (this.token) {
        if (this.receiptDirty) {
          await this.post('/metrics',{_stdio_metrics:this.takeStdioMetrics()},AbortSignal.timeout(2000)).catch(()=>{});
        }
        await this.post('/detach', {}, AbortSignal.timeout(2000));
      }
    } catch (err: unknown) {
      const errCode = typeof asDaemonError(err).code === 'string' ? (asDaemonError(err).code as string) : '';
      if (!([E.NOT_CONNECTED, E.INTERRUPTED, E.AUTH_FAILED, E.TIMEOUT] as string[]).includes(errCode)) throw err;
    } finally {
      this.invalidate(this.sessionGen);
    }
  }
}
