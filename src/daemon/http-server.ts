import http from 'node:http';
import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { PROTOCOL_VERSION,API_VERSION,LIMITS,ContractError,ERROR_CODES as E,normalizeError } from '../contracts/index.js';
import { renderMetricsReport } from './metrics-report.js';

const nonce = (): string => randomBytes(32).toString('hex');
const valid = (n: unknown): n is string => typeof n === 'string' && /^[0-9a-f]{64}$/.test(n);
function deny(): never { throw new ContractError(E.AUTH_FAILED, 'Private Daemon authentication failed.'); }

export interface PendingChallenge {
  c: string;
  until: number;
}

export interface HttpSession {
  client: string;
  lease: http.ServerResponse;
  signal: AbortSignal;
  timer?: ReturnType<typeof setInterval>;
}

export interface PrivateHttpServerOptions {
  core: any;
  secret: string;
  host?: string;
  port?: number;
  heartbeatMs?: number;
  bodyTimeoutMs?: number;
  maxMissedHeartbeats?: number;
}

export class PrivateHttpServer {
  core: any;
  secret!: string;
  host!: string;
  port!: number;
  heartbeatMs!: number;
  bodyTimeoutMs!: number;
  maxMissedHeartbeats!: number;
  pending: Map<string, PendingChallenge>;
  sessions: Map<string, HttpSession>;
  requests: Set<AbortController>;
  server: http.Server;

  constructor({ core, secret, host = LIMITS.DEFAULT_DAEMON_HOST, port = LIMITS.DEFAULT_DAEMON_PORT, heartbeatMs = 30_000, bodyTimeoutMs = 15_000, maxMissedHeartbeats = 3 }: PrivateHttpServerOptions) {
    if (host!=='127.0.0.1' || !secret) throw new TypeError('A loopback address and shared secret are required.');
    Object.assign(this,{ core,secret,host,port,heartbeatMs,bodyTimeoutMs,maxMissedHeartbeats });
    this.pending=new Map(); this.sessions=new Map(); this.requests=new Set();
    this.server=http.createServer((req,res)=>this.serve(req,res));
    this.server.requestTimeout=0;
    this.server.keepAliveTimeout=0;
  }
  async listen(): Promise<this> {
    await new Promise<void>((resolve,reject)=>{
      const fail=(err: Error)=>{ this.server.off('listening',ready); reject(err); };
      const ready=()=>{ this.server.off('error',fail); resolve(); };
      this.server.once('error',fail).once('listening',ready).listen({ host:this.host,port:this.port,exclusive:true });
    });
    this.port=(this.server.address() as { port: number }).port; return this;
  }
  proof(role: string, c: string, s: string): string {
    return createHmac('sha256',this.secret).update([role,c,s,PROTOCOL_VERSION,API_VERSION].join(':')).digest('hex');
  }
  async serve(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const controller=new AbortController(); this.requests.add(controller);
    res.on('close',()=>controller.abort());
    const reply=(code: number, data: unknown)=>{ if (!res.destroyed) res.writeHead(code,{ 'Content-Type':'application/json','Cache-Control':'no-store' }).end(JSON.stringify(data)); };
    try {
      if (req.socket.remoteAddress!=='127.0.0.1' || req.headers.host!=='127.0.0.1:'+this.port ||
          (req.headers.origin!==undefined && req.headers.origin!=='http://'+req.headers.host)) deny();
      if (req.method!=='POST' || req.headers['content-type']!=='application/json') deny();
      const chunks: Buffer[]=[]; let bytes=0;
      let bodyTimedOut = false;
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
      let data: any;
      try { data=JSON.parse(Buffer.concat(chunks).toString()); }
      catch { throw new ContractError(E.BAD_ARGUMENT,'Expected JSON.'); }
      if (!data || typeof data!=='object') throw new ContractError(E.BAD_ARGUMENT,'Expected object.');
      if (req.url==='/challenge' || req.url==='/attach') {
        if (data.protocol_version!==PROTOCOL_VERSION || data.api_version!==API_VERSION)
          throw new ContractError(E.VERSION_MISMATCH,'Update Bridge and Daemon to matching protocol and API versions.');
        if (!valid(data.client_nonce)) deny();
        const c=data.client_nonce,now=Date.now();
        for (const [k,v] of this.pending) if (v.until<=now) this.pending.delete(k);
        if (req.url==='/challenge') {
          if (this.pending.size>=256) this.pending.delete(this.pending.keys().next().value!);
          const s=nonce(); this.pending.set(s,{ c,until:now+10000 });
          reply(200,{ daemon_instance_id:this.core.instanceId,protocol_version:PROTOCOL_VERSION,api_version:API_VERSION,server_nonce:s,proof:this.proof('server',c,s) }); return;
        }
        const s=data.server_nonce, challenge=this.pending.get(s); this.pending.delete(s);
        if (!challenge || challenge.c!==c || !valid(data.proof) ||
            !timingSafeEqual(Buffer.from(this.proof('client',c,s)),Buffer.from(data.proof))) deny();
        const token=nonce(),client=nonce().slice(0,24);
        // The attachment socket is the driver's lifetime. Even a killed Bridge
        // releases control without a login or replaying a write.
        const session: HttpSession = { client, lease: res, signal: controller.signal };
        this.sessions.set(token,session);
        let missedHeartbeats = 0;
        const onDrain = () => { missedHeartbeats = 0; };
        res.on('drain', onDrain);
        session.timer=setInterval(()=>{
          if (res.destroyed) return;
          if (res.writableNeedDrain) {
            missedHeartbeats++;
            if (missedHeartbeats >= this.maxMissedHeartbeats) {
              clearInterval(session.timer);
              res.off('drain', onDrain);
              res.destroy();
            }
            return;
          }
          missedHeartbeats = 0;
          res.write('\n');
        },this.heartbeatMs).unref();
        res.once('close',()=>{ clearInterval(session.timer); res.off('drain', onDrain); this.sessions.delete(token); this.core.detach(client); });
        req.setTimeout?.(0); res.setTimeout?.(0); req.socket?.setKeepAlive?.(true,30_000);
        res.writeHead(200,{ 'Cache-Control':'no-store','X-Gemini-Session':token,'X-Gemini-Instance':this.core.instanceId }); res.flushHeaders(); return;
      }
      const token=req.headers.authorization?.replace(/^Bearer /,''),session=this.sessions.get(token!);
      if (!session || req.headers.authorization!=='Bearer '+token) deny();
      if (req.url==='/detach') {
        clearInterval(session.timer); this.sessions.delete(token!); this.core.detach(session.client); session.lease.end(); reply(200,{}); return;
      }
      if (req.url==='/metrics') {
        const fmt=data?.format;
        if (fmt!==undefined && fmt!=='json' && fmt!=='markdown') {
          throw new ContractError(E.BAD_ARGUMENT,'Metrics format must be "json" or "markdown".');
        }
        if (data?._stdio_metrics && typeof data._stdio_metrics==='object') this.core.recordStdioMetrics?.(data._stdio_metrics);
        const snap=this.core.metricsSnapshot();
        reply(200,fmt==='markdown' ? { format:'markdown',markdown:renderMetricsReport(snap) } : snap);
        return;
      }
      if (req.url!=='/call') throw new ContractError(E.API_UNKNOWN,'Unknown Daemon endpoint.');
      if (data?._stdio_metrics && typeof data._stdio_metrics==='object') this.core.recordStdioMetrics?.(data._stdio_metrics);
      const delivered=Array.isArray(data._delivered)?data._delivered:undefined;
      const desktopCompact=data._desktop_compact===true;
      const deliveredQuerySeqs=data._delivered_query_seqs;
      if (deliveredQuerySeqs!==undefined && (!Array.isArray(deliveredQuerySeqs) || deliveredQuerySeqs.length>512 ||
          !deliveredQuerySeqs.every(seq=>Number.isSafeInteger(seq) && seq>0)))
        throw new ContractError(E.BAD_ARGUMENT,'Invalid delivered query sequence list.');
      let compactEnvelope: any = null;
      const result=await this.core.call(data.name,data.args,{
        client:session.client,
        signal:AbortSignal.any([controller.signal,session.signal]),
        ...(delivered?{ delivered }:{}),
        ...(deliveredQuerySeqs?{ deliveredQuerySeqs }:{}),
        ...(desktopCompact?{
          desktopCompact:true,
          stateAck:data._state_ack,
          onEnvelope:(env: any)=>{ compactEnvelope=env; },
        }:{}),
      });
      reply(200,compactEnvelope && result && typeof result==='object' ? { ...result, _compact_envelope:compactEnvelope } : result);
    } catch(err) {
      const error=normalizeError(err);
      reply(error.code===E.AUTH_FAILED?403:error.code===E.VERSION_MISMATCH?409:400,{ error });
    } finally { this.requests.delete(controller); }
  }
  async close(): Promise<void> {
    for (const c of this.requests) c.abort();
    for (const { client,lease,timer } of this.sessions.values()) { clearInterval(timer); this.core.detach(client); lease.end(); }
    this.sessions.clear(); this.pending.clear();
    const closed=new Promise<void>(resolve=>this.server.close(()=>resolve()));
    this.server.closeAllConnections(); await closed;
  }
}
