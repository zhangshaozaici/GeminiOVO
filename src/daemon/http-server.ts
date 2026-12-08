import http from 'node:http';
import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { PROTOCOL_VERSION,API_VERSION,LIMITS,ContractError,ERROR_CODES as E,normalizeError } from '../contracts/index.js';
import { renderMetricsReport } from './metrics-report.js';
import type { FlightTraceRecordInput } from './flight-recorder.js';
import { asRecord, type DaemonCoreHttpPort, type McpCallMeta, type UnknownRecord } from './types.js';

interface HttpCallMeta extends McpCallMeta {
  receiptSource?: string;
}

interface ReceiptSourceAwareCore extends DaemonCoreHttpPort {
  clearReceiptSource?: (source: string) => void;
}

const nonce = (): string => randomBytes(32).toString('hex');
const mintRequestId = (): string => 'req_' + randomBytes(4).toString('hex');
const valid = (n: unknown): n is string => typeof n === 'string' && /^[0-9a-f]{64}$/.test(n);
function deny(): never { throw new ContractError(E.AUTH_FAILED, 'Private Daemon authentication failed.'); }

const DEFAULT_MAX_SESSIONS = 16;
const DEFAULT_CONTROLLER_HEARTBEAT_TTL_MS = 45_000;
const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 60_000;

export type LoopbackBindHost = '127.0.0.1' | '::1' | 'localhost';

export function normalizeLoopbackHost(host: unknown): LoopbackBindHost | null {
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

export function isLoopbackHost(host: unknown): boolean {
  return normalizeLoopbackHost(host) !== null;
}

export function isLoopbackRemoteAddress(addr: unknown): boolean {
  if (typeof addr !== 'string') return false;
  const normalized = addr.trim().toLowerCase();
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === '::ffff:127.0.0.1';
}

export function formatLoopbackHostPort(host: string, port: number): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]:${port}` : `${host}:${port}`;
}

export function formatLoopbackBaseUrl(host: string, port: number): string {
  return `http://${formatLoopbackHostPort(host, port)}`;
}

export function isAllowedLoopbackHostHeader(hostHeader: unknown, port: number): boolean {
  if (typeof hostHeader !== 'string') return false;
  const normalized = hostHeader.trim().toLowerCase();
  return (
    normalized === `127.0.0.1:${port}` ||
    normalized === `localhost:${port}` ||
    normalized === `[::1]:${port}`
  );
}

export function isAllowedLoopbackOriginHeader(originHeader: unknown, port: number): boolean {
  if (originHeader === undefined) return true;
  if (typeof originHeader !== 'string') return false;
  const normalized = originHeader.trim().toLowerCase();
  return (
    normalized === `http://127.0.0.1:${port}` ||
    normalized === `http://localhost:${port}` ||
    normalized === `http://[::1]:${port}`
  );
}

export interface PendingChallenge {
  c: string;
  until: number;
}

export interface HttpSession {
  client: string;
  receiptSource?: string;
  lease: http.ServerResponse;
  signal: AbortSignal;
  createdAt: number;
  lastHeartbeatAt: number;
  timer?: ReturnType<typeof setInterval>;
  onDrain?: () => void;
}

export interface HttpTraceSink {
  record: (input: FlightTraceRecordInput) => unknown;
}

export interface PrivateHttpServerOptions {
  core?: DaemonCoreHttpPort | null;
  secret: string;
  host?: string;
  port?: number;
  heartbeatMs?: number;
  bodyTimeoutMs?: number;
  maxMissedHeartbeats?: number;
  maxSessions?: number;
  controllerHeartbeatTtlMs?: number;
  trace?: HttpTraceSink | null;
  onReloadProfiles?: (() => Promise<Record<string, unknown>> | Record<string, unknown>) | null;
}

export class PrivateHttpServer {
  core!: DaemonCoreHttpPort | null;
  secret!: string;
  host!: string;
  port!: number;
  heartbeatMs!: number;
  bodyTimeoutMs!: number;
  maxMissedHeartbeats!: number;
  maxSessions!: number;
  controllerHeartbeatTtlMs!: number;
  trace: HttpTraceSink | null;
  onReloadProfiles: (() => Promise<Record<string, unknown>> | Record<string, unknown>) | null;
  pending: Map<string, PendingChallenge>;
  sessions: Map<string, HttpSession>;
  requests: Set<AbortController>;
  server: http.Server;

  constructor({
    core = null,
    secret,
    host = LIMITS.DEFAULT_DAEMON_HOST,
    port = LIMITS.DEFAULT_DAEMON_PORT,
    heartbeatMs = 30_000,
    bodyTimeoutMs = 15_000,
    maxMissedHeartbeats = 3,
    maxSessions = DEFAULT_MAX_SESSIONS,
    controllerHeartbeatTtlMs = DEFAULT_CONTROLLER_HEARTBEAT_TTL_MS,
    trace = null,
    onReloadProfiles = null,
  }: PrivateHttpServerOptions) {
    const normalizedHost = normalizeLoopbackHost(host);
    if (!normalizedHost || !secret) throw new TypeError('A loopback address and shared secret are required.');
    const resolvedMaxSessions = Number.isSafeInteger(maxSessions) && maxSessions >= 1 ? maxSessions : DEFAULT_MAX_SESSIONS;
    const resolvedTtlMs = Number.isFinite(controllerHeartbeatTtlMs) && controllerHeartbeatTtlMs >= 0
      ? controllerHeartbeatTtlMs
      : DEFAULT_CONTROLLER_HEARTBEAT_TTL_MS;
    Object.assign(this,{
      core,secret,host:normalizedHost,port,heartbeatMs,bodyTimeoutMs,maxMissedHeartbeats,
      maxSessions: resolvedMaxSessions,
      controllerHeartbeatTtlMs: resolvedTtlMs,
    });
    this.trace = trace ?? null;
    this.onReloadProfiles = onReloadProfiles ?? null;
    this.pending=new Map(); this.sessions=new Map(); this.requests=new Set();
    this.server=http.createServer((req,res)=>this.serve(req,res));
    this.server.requestTimeout=0;
    this.server.keepAliveTimeout=DEFAULT_KEEP_ALIVE_TIMEOUT_MS;
  }
  get listenAddress(): string {
    return formatLoopbackHostPort(this.host, this.port);
  }
  get url(): string {
    return formatLoopbackBaseUrl(this.host, this.port);
  }
  attachCore(core: DaemonCoreHttpPort | null): void {
    this.core = core;
  }
  setReloadProfilesHandler(fn: (() => Promise<Record<string, unknown>> | Record<string, unknown>) | null): void {
    this.onReloadProfiles = fn;
  }
  _recordTrace(ev: Omit<FlightTraceRecordInput, 'cat'>): void {
    const sink: HttpTraceSink | null | undefined = this.trace ?? this.core?.trace;
    sink?.record?.({ cat: 'http', ...ev });
  }
  _destroySession(token: string, session: HttpSession, reason?: string): void {
    const wasController = this.core?.controller === session.client;
    if (session.timer) clearInterval(session.timer);
    if (session.onDrain) session.lease.off('drain', session.onDrain);
    this.sessions.delete(token);
    this.core?.detach?.(session.client);
    if (reason === 'controller_heartbeat_expired') {
      this._recordTrace({
        event: 'controller_heartbeat_expired',
        level: 'warn',
        ok: false,
        reason: 'heartbeat_expired',
        detail: { client: session.client, ttlMs: this.controllerHeartbeatTtlMs },
      });
    } else if (reason) {
      this._recordTrace({
        event: 'session_evicted',
        level: 'warn',
        ok: true,
        reason,
        detail: { client: session.client, wasController },
      });
    }
    if (!session.lease.destroyed) session.lease.destroy();
  }
  _reapStaleController(now = Date.now()): void {
    const controllerId = this.core?.controller;
    if (!controllerId || !Number.isFinite(this.controllerHeartbeatTtlMs) || this.controllerHeartbeatTtlMs <= 0) return;
    for (const [token, session] of this.sessions) {
      if (session.client === controllerId) {
        if (now - session.lastHeartbeatAt > this.controllerHeartbeatTtlMs) {
          this._destroySession(token, session, 'controller_heartbeat_expired');
        }
        return;
      }
    }
  }
  _evictForCapacity(now = Date.now()): boolean {
    if (this.sessions.size < this.maxSessions) return true;
    if (Number.isFinite(this.controllerHeartbeatTtlMs) && this.controllerHeartbeatTtlMs > 0) {
      for (const [token, session] of [...this.sessions.entries()]) {
        if (now - session.lastHeartbeatAt > this.controllerHeartbeatTtlMs) {
          const isCtrl = this.core?.controller === session.client;
          this._destroySession(token, session, isCtrl ? 'controller_heartbeat_expired' : 'heartbeat_expired');
        }
      }
    }
    if (this.sessions.size < this.maxSessions) return true;
    const controllerId = this.core?.controller ?? null;
    let oldestToken: string | null = null;
    let oldestSession: HttpSession | null = null;
    for (const [token, session] of this.sessions) {
      if (controllerId && session.client === controllerId) continue;
      if (!oldestSession || session.lastHeartbeatAt < oldestSession.lastHeartbeatAt) {
        oldestToken = token;
        oldestSession = session;
      }
    }
    if (oldestToken && oldestSession) {
      this._destroySession(oldestToken, oldestSession, 'capacity_eviction');
    }
    return this.sessions.size < this.maxSessions;
  }
  async listen(): Promise<this> {
    const requestedEphemeral = this.port === 0;
    const FETCH_BAD_PORTS = new Set([
      1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061,
      6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080,
    ]);
    for (let attempt = 0; attempt < 8; attempt++) {
      await new Promise<void>((resolve,reject)=>{
        const fail=(err: Error)=>{ this.server.off('listening',ready); reject(err); };
        const ready=()=>{ this.server.off('error',fail); resolve(); };
        this.server.once('error',fail).once('listening',ready).listen({ host:this.host,port:this.port,exclusive:true });
      });
      const assigned = (this.server.address() as { port: number }).port;
      if (!requestedEphemeral || !FETCH_BAD_PORTS.has(assigned) || attempt === 7) {
        this.port = assigned;
        return this;
      }
      await new Promise<void>((resolve) => this.server.close(() => resolve()));
    }
    return this;
  }
  proof(role: string, c: string, s: string): string {
    return createHmac('sha256',this.secret).update([role,c,s,PROTOCOL_VERSION,API_VERSION].join(':')).digest('hex');
  }
  async serve(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const controller=new AbortController(); this.requests.add(controller);
    res.on('close',()=>controller.abort());
    const reply=(code: number, data: unknown): { bytes: number; chars: number }=>{
      if (res.destroyed) return { bytes: 0, chars: 0 };
      const serialized = JSON.stringify(data);
      res.writeHead(code,{ 'Content-Type':'application/json','Cache-Control':'no-store' }).end(serialized);
      return { bytes: Buffer.byteLength(serialized, 'utf8'), chars: serialized.length };
    };
    let requestId: string | null = null;
    let bodyTimedOut = false;
    const callMetricsHook: { finalize: ((resBytes: number, resChars?: number) => void) | null } = { finalize: null };
    try {
      if (
        !isLoopbackRemoteAddress(req.socket.remoteAddress) ||
        !isAllowedLoopbackHostHeader(req.headers.host, this.port) ||
        !isAllowedLoopbackOriginHeader(req.headers.origin, this.port)
      ) deny();
      if (req.url==='/health' && (req.method==='GET' || req.method==='POST')) {
        reply(200,{
          ok:true,
          ready:Boolean(this.core),
          starting:!this.core,
          daemon_instance_id:this.core?.instanceId ?? null,
          protocol_version:PROTOCOL_VERSION,
          api_version:API_VERSION,
        });
        return;
      }
      if (req.method!=='POST' || req.headers['content-type']!=='application/json') deny();
      const chunks: Buffer[]=[]; let bytes=0;
      const bodyTimer = Number.isFinite(this.bodyTimeoutMs) && this.bodyTimeoutMs > 0
        ? setTimeout(() => {
            bodyTimedOut = true;
            req.destroy(new ContractError(E.TIMEOUT, 'Request body read timed out.'));
          }, this.bodyTimeoutMs)
        : null;
      bodyTimer?.unref?.();
      try {
        for await (const chunk of req) {
          if ((bytes+=chunk.length)>1024*1024) throw new ContractError(E.BAD_ARGUMENT,'Request too large.');
          chunks.push(chunk as Buffer);
        }
      } catch (err) {
        if (bodyTimedOut) throw new ContractError(E.TIMEOUT, 'Request body read timed out.');
        throw err;
      } finally {
        if (bodyTimer) clearTimeout(bodyTimer);
      }
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let parsedBody: unknown;
      try { parsedBody=JSON.parse(rawBody); }
      catch { throw new ContractError(E.BAD_ARGUMENT,'Expected JSON.'); }
      const data = asRecord(parsedBody);
      if (!data) throw new ContractError(E.BAD_ARGUMENT,'Expected object.');
      if (req.url==='/challenge') {
        if (data.protocol_version!==PROTOCOL_VERSION || data.api_version!==API_VERSION)
          throw new ContractError(E.VERSION_MISMATCH,'Update Bridge and Daemon to matching protocol and API versions.');
        if (!valid(data.client_nonce)) deny();
        const c=data.client_nonce,now=Date.now();
        for (const [k,v] of this.pending) if (v.until<=now) this.pending.delete(k);
        if (this.pending.size>=256) this.pending.delete(this.pending.keys().next().value!);
        const s=nonce(); this.pending.set(s,{ c,until:now+10000 });
        reply(200,{
          daemon_instance_id:this.core?.instanceId ?? null,
          ready:Boolean(this.core),
          protocol_version:PROTOCOL_VERSION,
          api_version:API_VERSION,
          server_nonce:s,
          proof:this.proof('server',c,s),
        });
        return;
      }
      if (!this.core) {
        reply(503,{
          ok:false,
          error:{ code:'DAEMON_STARTING', message:'Daemon is still starting.' },
          retryable:true,
        });
        return;
      }
      if (req.url==='/reload-profiles') {
        if (data.protocol_version!==PROTOCOL_VERSION || data.api_version!==API_VERSION)
          throw new ContractError(E.VERSION_MISMATCH,'Update Bridge and Daemon to matching protocol and API versions.');
        if (!valid(data.client_nonce)) deny();
        const c=data.client_nonce,now=Date.now();
        for (const [k,v] of this.pending) if (v.until<=now) this.pending.delete(k);
        const s=typeof data.server_nonce === 'string' ? data.server_nonce : '';
        const challenge=this.pending.get(s); this.pending.delete(s);
        if (!challenge || challenge.c!==c || !valid(data.proof) ||
            !timingSafeEqual(Buffer.from(this.proof('client',c,s)),Buffer.from(data.proof))) deny();
        if (!this.onReloadProfiles) {
          throw new ContractError(E.API_UNKNOWN,'Profile reload handler is not configured on this Daemon.');
        }
        const reloaded = await this.onReloadProfiles();
        this._recordTrace({ event: 'profiles_reloaded', level: 'info', ok: true, detail: reloaded });
        reply(200, reloaded);
        return;
      }
      if (req.url==='/attach') {
        if (data.protocol_version!==PROTOCOL_VERSION || data.api_version!==API_VERSION)
          throw new ContractError(E.VERSION_MISMATCH,'Update Bridge and Daemon to matching protocol and API versions.');
        if (!valid(data.client_nonce)) deny();
        const c=data.client_nonce,now=Date.now();
        for (const [k,v] of this.pending) if (v.until<=now) this.pending.delete(k);
        const s=typeof data.server_nonce === 'string' ? data.server_nonce : '';
        const challenge=this.pending.get(s); this.pending.delete(s);
        if (!challenge || challenge.c!==c || !valid(data.proof) ||
            !timingSafeEqual(Buffer.from(this.proof('client',c,s)),Buffer.from(data.proof))) deny();
        this._reapStaleController(now);
        if (this.sessions.size>=this.maxSessions && !this._evictForCapacity(now)) {
          this._recordTrace({
            event: 'session_evicted',
            level: 'warn',
            ok: false,
            reason: E.LIMIT_EXCEEDED,
            detail: { status: 429, sessions: this.sessions.size, maxSessions: this.maxSessions },
          });
          reply(429,{
            ok:false,
            error:{ code:E.LIMIT_EXCEEDED, message:'Maximum concurrent Daemon sessions reached.', retryable:true },
            retryable:true,
          });
          return;
        }
        const token=nonce(),client=nonce().slice(0,24);
        // The attachment socket is the driver's lifetime. Even a killed Bridge
        // releases control without a login or replaying a write.
        let missedHeartbeats = 0;
        const onDrain = () => { missedHeartbeats = 0; };
        const session: HttpSession = {
          client,
          lease: res,
          signal: controller.signal,
          createdAt: now,
          lastHeartbeatAt: now,
          onDrain,
        };
        this.sessions.set(token,session);
        res.on('drain', onDrain);
        session.timer=setInterval(()=>{
          if (res.destroyed) return;
          if (res.writableNeedDrain) {
            missedHeartbeats++;
            if (missedHeartbeats >= this.maxMissedHeartbeats) {
              this._recordTrace({
                event: 'session_evicted',
                level: 'warn',
                ok: false,
                reason: 'missed_heartbeats',
                detail: { client, missedHeartbeats, maxMissedHeartbeats: this.maxMissedHeartbeats },
              });
              clearInterval(session.timer);
              res.off('drain', onDrain);
              res.destroy();
            }
            return;
          }
          missedHeartbeats = 0;
          res.write('\n');
        },this.heartbeatMs).unref();
        res.once('close',()=>{
          clearInterval(session.timer);
          res.off('drain', onDrain);
          const stillActive = this.sessions.get(token)===session;
          if (stillActive) this.sessions.delete(token);
          const wasController = this.core?.controller === client;
          this.core?.detach?.(client);
          if (stillActive && wasController) {
            this._recordTrace({
              event: 'controller_detach',
              level: 'warn',
              ok: true,
              reason: 'socket_closed',
              detail: { client },
            });
          }
        });
        req.setTimeout?.(0); res.setTimeout?.(0); req.socket?.setKeepAlive?.(true,30_000);
        res.writeHead(200,{
          'Cache-Control':'no-store',
          'X-Gemini-Session':token,
          'X-Gemini-Instance':this.core.instanceId,
          'X-Gemini-Heartbeat-Ms':String(this.heartbeatMs),
        });
        res.flushHeaders();
        return;
      }
      const token=req.headers.authorization?.replace(/^Bearer /,''),session=this.sessions.get(token!);
      if (!session || req.headers.authorization!=='Bearer '+token) deny();
      if (req.url==='/heartbeat') {
        const now=Date.now();
        session.lastHeartbeatAt=now;
        reply(200,{ ok:true, server_time:now, controller:this.core.controller===session.client });
        return;
      }
      if (req.url==='/detach') {
        const wasController = this.core?.controller === session.client;
        clearInterval(session.timer);
        if (session.onDrain) session.lease.off('drain', session.onDrain);
        this.sessions.delete(token!);
        this.core.detach(session.client);
        if (session.receiptSource) {
          (this.core as ReceiptSourceAwareCore).clearReceiptSource?.(session.receiptSource);
        }
        if (wasController) {
          this._recordTrace({
            event: 'controller_detach',
            level: 'info',
            ok: true,
            reason: 'explicit_detach',
            detail: { client: session.client },
          });
        }
        session.lease.end();
        reply(200,{});
        return;
      }
      if (req.url==='/metrics') {
        session.lastHeartbeatAt=Date.now();
        const fmt=data?.format;
        if (fmt!==undefined && fmt!=='json' && fmt!=='markdown') {
          throw new ContractError(E.BAD_ARGUMENT,'Metrics format must be "json" or "markdown".');
        }
        const stdioMetrics = asRecord(data._stdio_metrics);
        if (stdioMetrics) this.core.recordStdioMetrics?.(stdioMetrics);
        const snap=this.core.metricsSnapshot();
        reply(200,fmt==='markdown' ? { format:'markdown',markdown:renderMetricsReport(snap) } : snap);
        return;
      }
      if (req.url!=='/call') throw new ContractError(E.API_UNKNOWN,'Unknown Daemon endpoint.');
      const callNow=Date.now();
      session.lastHeartbeatAt=callNow;
      this._reapStaleController(callNow);
      const callStdioMetrics = asRecord(data._stdio_metrics);
      if (callStdioMetrics) this.core.recordStdioMetrics?.(callStdioMetrics);
      const delivered=Array.isArray(data._delivered)?data._delivered:undefined;
      const desktopCompact=data._desktop_compact===true;
      const deliveredQuerySeqs=data._delivered_query_seqs;
      if (deliveredQuerySeqs!==undefined && (!Array.isArray(deliveredQuerySeqs) || deliveredQuerySeqs.length>512 ||
          !deliveredQuerySeqs.every((seq): seq is number => Number.isSafeInteger(seq) && seq>0)))
        throw new ContractError(E.BAD_ARGUMENT,'Invalid delivered query sequence list.');
      const rawReceiptSource = data._receipt_source;
      const receiptSource =
        typeof rawReceiptSource === 'string' && rawReceiptSource.trim().length > 0 && rawReceiptSource.length <= 64
          ? rawReceiptSource.trim()
          : undefined;
      if (receiptSource) session.receiptSource = receiptSource;
      const argsObj = asRecord(data.args);
      const explicitReqId =
        typeof argsObj?.request_id === 'string' && argsObj.request_id.trim().length > 0
          ? argsObj.request_id.trim()
          : null;
      requestId = explicitReqId ?? mintRequestId();
      const mcpArgsText = JSON.stringify(data.args ?? {});
      const mcpArgsBytes = Buffer.byteLength(mcpArgsText, 'utf8');
      let compactEnvelope: unknown = null;
      const callMeta: HttpCallMeta = {
        client:session.client,
        signal:AbortSignal.any([controller.signal,session.signal]),
        requestId,
        reqBytes: mcpArgsBytes,
        reqChars: mcpArgsText.length,
        registerResponseMetrics: (cb: (resBytes: number, resChars?: number) => void) => {
          callMetricsHook.finalize = cb;
        },
        ...(receiptSource ? { receiptSource } : {}),
        ...(delivered?{ delivered }:{}),
        ...(deliveredQuerySeqs?{ deliveredQuerySeqs }:{}),
        ...(desktopCompact?{
          desktopCompact:true,
          stateAck:data._state_ack,
          onEnvelope:(env: unknown)=>{ compactEnvelope=env; },
        }:{}),
      };
      const result=await this.core.call(data.name,data.args,callMeta);
      const resultObj = asRecord(result);
      let mcpResChars = 0;
      let mcpResBytes = 0;
      if (!res.destroyed) {
        const baseSerialized = JSON.stringify(result);
        mcpResChars = baseSerialized.length;
        mcpResBytes = Buffer.byteLength(baseSerialized, 'utf8');
        let wireSerialized = baseSerialized;
        if (compactEnvelope && resultObj && baseSerialized.endsWith('}')) {
          const sep = Object.keys(resultObj).length > 0 ? ',' : '';
          wireSerialized = baseSerialized.slice(0, -1) + sep + '"_compact_envelope":' + JSON.stringify(compactEnvelope) + '}';
        }
        res.writeHead(200,{ 'Content-Type':'application/json','Cache-Control':'no-store' }).end(wireSerialized);
      }
      callMetricsHook.finalize?.(mcpResBytes, mcpResChars);
      callMetricsHook.finalize = null;
    } catch(err) {
      const error=normalizeError(err);
      if (bodyTimedOut) {
        this._recordTrace({
          event: 'body_timeout',
          level: 'warn',
          request_id: requestId,
          ok: false,
          reason: E.TIMEOUT,
          detail: { status: 408, method: req.method ?? null, path: req.url ?? null, timeoutMs: this.bodyTimeoutMs },
        });
      } else if (error.code === E.AUTH_FAILED) {
        this._recordTrace({
          event: 'auth_failed',
          level: 'warn',
          request_id: requestId,
          ok: false,
          reason: E.AUTH_FAILED,
          detail: { status: 403, method: req.method ?? null, path: req.url ?? null },
        });
      } else if (error.code === E.VERSION_MISMATCH) {
        this._recordTrace({
          event: 'version_mismatch',
          level: 'warn',
          request_id: requestId,
          ok: false,
          reason: E.VERSION_MISMATCH,
          detail: { status: 409, method: req.method ?? null, path: req.url ?? null },
        });
      }
      const sent = reply(error.code===E.AUTH_FAILED?403:error.code===E.VERSION_MISMATCH?409:400,{ error });
      callMetricsHook.finalize?.(sent.bytes, sent.chars);
      callMetricsHook.finalize = null;
    } finally {
      if (callMetricsHook.finalize) {
        callMetricsHook.finalize(0, 0);
        callMetricsHook.finalize = null;
      }
      this.requests.delete(controller);
    }
  }
  async close(): Promise<void> {
    for (const c of this.requests) c.abort();
    for (const { client,lease,timer,onDrain } of this.sessions.values()) {
      clearInterval(timer);
      if (onDrain) lease.off('drain', onDrain);
      this.core?.detach?.(client);
      lease.end();
    }
    this.sessions.clear(); this.pending.clear();
    const closed=new Promise<void>(resolve=>this.server.close(()=>resolve()));
    this.server.closeAllConnections(); await closed;
  }
}
