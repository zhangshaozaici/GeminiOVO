import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
import {
  API_VERSION,
  PROTOCOL_VERSION,
  LIMITS,
  PLAYBOOK_CATALOG,
  MCP_TOOLS,
  getMcpTool,
  getPlaybookSpec,
  normalizeError,
  type PlaybookCatalogDescriptor,
} from '../contracts/index.js';
import {
  GUIDE_RESOURCE,
  GUIDE_REUSE_RESOURCE_TEMPLATE,
  MCP_INSTRUCTIONS,
  MCP_PROMPTS,
  loadChatPersonaSession,
  renderGuideMarkdown,
  renderMcpPrompt,
  resolveGuideResource,
} from './guide.js';
import type {
  BridgeTimingInput,
  CompactEnvelope,
  DaemonCallOptions,
  DaemonMetricsOptions,
  DeliveredReceipt,
  DiagnosticStream,
  StateAckInput,
  StateAckRecord,
} from './daemon-client.js';

export type JsonRpcId = string | number | null;

const serverVersion: string = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

export interface JsonRpcErrorReply {
  jsonrpc: '2.0';
  id: JsonRpcId;
  error: { code: number; message: string };
}

export interface JsonRpcResultReply {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result: Record<string, unknown>;
}

export type JsonRpcReply = JsonRpcErrorReply | JsonRpcResultReply;

export interface BridgeClientLike {
  desktopCompact?: boolean;
  daemonInstanceId?: string | null;
  sessionGen?: number;
  stateAck?: StateAckRecord | null;
  call(name: string, args: Record<string, unknown>, options?: DaemonCallOptions): Promise<Record<string, unknown>>;
  metrics(options?: DaemonMetricsOptions): Promise<Record<string, unknown>>;
  close?: () => Promise<void>;
  markDelivered?: (receipt: DeliveredReceipt, attachGen: number) => boolean;
  markDeliveredQueries?: (seqs: Iterable<number>, attachGen: number) => void;
  markStateAck?: (ack: StateAckInput, attachGen: number) => boolean;
  cacheFullState?: (epoch: number, rev: number, runtimeState: string) => void;
  getCachedFullState?: (epoch: number, rev: number) => string | null;
  recordReceiptOutcome?: (outcome: string, instance?: string | null) => void;
  recordStdioEmit?: (stats: { frames?: number; chars?: number; bytes?: number }) => void;
  recordBridgeTiming?: (sample: BridgeTimingInput) => void;
}

export interface LineTransportLike {
  listen(fn: (line: string) => void | Promise<void>): unknown;
  send(line: string, onWritten?: (err: Error | null) => void): unknown;
  onClose(fn: () => void): void;
  close(): void;
}

interface PendingRequestState {
  controller: AbortController;
  canceled: boolean;
  instance: string | null;
}

interface DispatchOutcome {
  reply: JsonRpcReply | undefined;
  value?: Record<string, unknown>;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  attachGen?: number;
  compactEnvelope?: CompactEnvelope | null;
  reqState?: PendingRequestState;
}

const versions=['2025-11-25','2025-06-18','2025-03-26','2024-11-05'];
const failure=(id: unknown, code: number, message: string): JsonRpcErrorReply => ({
  jsonrpc:'2.0',
  id: typeof id === 'string' || typeof id === 'number' ? id : null,
  error:{ code,message },
});
export const METRICS_RESOURCE=Object.freeze({
  uri:'gemini-ovo://metrics',
  name:'GeminiOVO Diagnostics Metrics',
  description:'Agent-only telemetry: estimated MCP token usage, delta compression savings, action latencies, tick smoothness, and error counts.',
  mimeType:'application/json',
});
export const METRICS_REPORT_RESOURCE=Object.freeze({
  uri:'gemini-ovo://metrics/report',
  name:'GeminiOVO Diagnostics Report (Markdown)',
  description:'Agent-only visual Markdown diagnostic dashboard: KPIs, auto-detected anomalies, V5 primitive breakdown, blocker reasons, and recent job/issue traces.',
  mimeType:'text/markdown',
});
export { GUIDE_RESOURCE, GUIDE_REUSE_RESOURCE_TEMPLATE };

const PLAYBOOK_DETAIL_URI_PREFIX = 'gemini-ovo://playbooks/';
const playbookDetailUri = (id: string): string => `${PLAYBOOK_DETAIL_URI_PREFIX}${id}`;

export const PLAYBOOKS_RESOURCE=Object.freeze({
  uri:'gemini-ovo://playbooks',
  name:'GeminiOVO Built-in Playbooks Catalog',
  description:'Full catalog of built-in V5 playbooks and parameter schemas for run_script({ playbook, params }).',
  mimeType:'application/json',
});

export const PLAYBOOKS_SUMMARY_RESOURCE=Object.freeze({
  uri:'gemini-ovo://playbooks/summary',
  name:'GeminiOVO Built-in Playbooks Summary',
  description:'Compact index of built-in V5 playbooks (id, version, stage, summary, detail URI) for on-demand lookup before reading gemini-ovo://playbooks/<id>.',
  mimeType:'application/json',
});

export const PLAYBOOK_RESOURCE_TEMPLATE=Object.freeze({
  uriTemplate:'gemini-ovo://playbooks/{id}',
  name:'GeminiOVO Built-in Playbook Detail',
  description:'Parameter schema, defaults, version, and call budget for a single built-in V5 playbook.',
  mimeType:'application/json',
});

export const PLAYBOOK_DETAIL_RESOURCES=Object.freeze(
  PLAYBOOK_CATALOG.map((pb) => Object.freeze({
    uri:playbookDetailUri(pb.id),
    name:`GeminiOVO Playbook: ${pb.id}`,
    description:pb.summary,
    mimeType:'application/json',
  })),
);

function buildPlaybooksMeta() {
  return {
    api_version: API_VERSION,
    protocol_version: PROTOCOL_VERSION,
    limits: {
      max_write_calls: LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_WRITE_CALLS,
      max_read_calls: LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_READ_CALLS,
      wall_ms: LIMITS.RUN_SCRIPT_WALL_MS,
    },
  };
}

function buildPlaybooksPayload() {
  return {
    ...buildPlaybooksMeta(),
    playbooks: PLAYBOOK_CATALOG,
  };
}

function buildPlaybooksSummaryPayload() {
  return {
    ...buildPlaybooksMeta(),
    detail_uri_template: PLAYBOOK_RESOURCE_TEMPLATE.uriTemplate,
    full_catalog_uri: PLAYBOOKS_RESOURCE.uri,
    playbooks: PLAYBOOK_CATALOG.map((pb) => ({
      id: pb.id,
      version: pb.version,
      stage: pb.stage,
      summary: pb.summary,
      uri: playbookDetailUri(pb.id),
    })),
  };
}

function buildPlaybookDetailPayload(playbook: PlaybookCatalogDescriptor) {
  return {
    ...buildPlaybooksMeta(),
    playbook,
  };
}

function resolvePlaybookResource(uri: unknown): { uri: string; mimeType: string; payload: () => Record<string, unknown> } | null {
  if (typeof uri !== 'string') return null;
  if (uri === PLAYBOOKS_RESOURCE.uri) {
    return { uri: PLAYBOOKS_RESOURCE.uri, mimeType: PLAYBOOKS_RESOURCE.mimeType, payload: buildPlaybooksPayload };
  }
  if (uri === PLAYBOOKS_SUMMARY_RESOURCE.uri) {
    return { uri: PLAYBOOKS_SUMMARY_RESOURCE.uri, mimeType: PLAYBOOKS_SUMMARY_RESOURCE.mimeType, payload: buildPlaybooksSummaryPayload };
  }
  if (uri.startsWith(PLAYBOOK_DETAIL_URI_PREFIX)) {
    const playbookId = uri.slice(PLAYBOOK_DETAIL_URI_PREFIX.length);
    const spec = getPlaybookSpec(playbookId);
    if (!spec) return null;
    return {
      uri: playbookDetailUri(spec.id),
      mimeType: PLAYBOOKS_RESOURCE.mimeType,
      payload: () => buildPlaybookDetailPayload(spec),
    };
  }
  return null;
}

function parseRuntimeStateAttrs(text: unknown) {
  if (typeof text !== 'string') return null;
  const headEnd = text.indexOf('>');
  if (!text.startsWith('<runtime_state ') || headEnd < 0) return null;
  const head = text.slice(0, headEnd + 1);
  const epochMatch = /\bepoch="(\d+)"/.exec(head);
  const revMatch = /\brev="(\d+)"/.exec(head);
  if (!epochMatch || !revMatch) return null;
  const baseMatch = /\bbase_rev="(\d+)"/.exec(head);
  return {
    epoch: Number(epochMatch[1]),
    rev: Number(revMatch[1]),
    baseRev: baseMatch ? Number(baseMatch[1]) : null,
  };
}

const DEFAULT_MAX_IN_FLIGHT = 16;

export class StdioMcpBridge {
  private readonly chatPersona = loadChatPersonaSession();
  client: BridgeClientLike | undefined;
  diagnostics: DiagnosticStream | null;
  desktopCompact: boolean;
  maxInFlight: number;
  _inFlight: number;
  _dispatchWaiters: Array<() => void>;
  _queuedIds: Set<unknown>;
  phase: string;
  bridgeTimingSeq: number;
  pending: Map<unknown, PendingRequestState>;
  pendingWrites: Map<unknown, PendingRequestState>;
  canceled: Set<unknown>;
  transport: LineTransportLike | undefined;

  constructor({ client, diagnostics = process.stderr, desktopCompact, maxInFlight = DEFAULT_MAX_IN_FLIGHT }: { client?: BridgeClientLike; diagnostics?: DiagnosticStream | null; desktopCompact?: boolean; maxInFlight?: number } = {}) {
    this.client=client; this.diagnostics=diagnostics ?? null;
    this.desktopCompact=Boolean(desktopCompact ?? client?.desktopCompact);
    this.maxInFlight=Number.isSafeInteger(maxInFlight) && maxInFlight >= 1 ? maxInFlight : DEFAULT_MAX_IN_FLIGHT;
    this._inFlight=0;
    this._dispatchWaiters=[];
    this._queuedIds=new Set();
    this.phase='new';
    this.bridgeTimingSeq=0;
    this.pending=new Map(); this.pendingWrites=new Map(); this.canceled=new Set();
  }
  async _waitForDispatchSlot(): Promise<boolean> {
    if (this._isClosed()) return false;
    await new Promise<void>((resolve) => {
      this._dispatchWaiters.push(resolve);
    });
    return !this._isClosed();
  }
  _releaseDispatchSlot(): void {
    const wake = !this._isClosed() ? this._dispatchWaiters.shift() : undefined;
    if (wake) {
      wake();
      return;
    }
    this._inFlight = Math.max(0, this._inFlight - 1);
  }
  _isClosed() { return this.phase === 'closed'; }
  _emitDiagnostic(event: string, fields: Record<string, unknown> = {}): void {
    if (!this.diagnostics || typeof this.diagnostics.write !== 'function') return;
    const payload = {
      ts: new Date().toISOString(),
      component: 'bridge',
      event,
      daemonInstanceId: this.client?.daemonInstanceId ?? null,
      ...fields,
    };
    try {
      this.diagnostics.write(JSON.stringify(payload) + '\n');
    } catch {
      // Never fail MCP framing on diagnostic stderr write errors.
    }
  }
  async _dispatch(msg: unknown): Promise<DispatchOutcome> {
    const rec = msg && typeof msg === 'object' ? (msg as Record<string, unknown>) : null;
    if (!rec || rec.jsonrpc!=='2.0' || typeof rec.method!=='string') return { reply:failure(rec?.id,-32600,'Invalid Request') };
    const id = rec.id;
    const method = rec.method;
    const params: Record<string, unknown> = rec.params && typeof rec.params==='object' && !Array.isArray(rec.params)
      ? (rec.params as Record<string, unknown>)
      : {};
    if (id===undefined) {
      if (method==='notifications/initialized' && this.phase==='initializing') this.phase='ready';
      if (method==='notifications/cancelled' && params.requestId!==undefined && params.requestId!==null) {
        this.canceled.add(params.requestId);
        const req=this.pending.get(params.requestId);
        if (req) {
          req.canceled=true;
          req.controller.abort();
        }
        const writeReq=this.pendingWrites.get(params.requestId);
        if (writeReq) {
          writeReq.canceled=true;
        }
        if (!req && !writeReq && !this._queuedIds.has(params.requestId)) {
          this.canceled.delete(params.requestId);
        }
      }
      return { reply:undefined };
    }
    const rpcId: JsonRpcId = typeof id === 'string' || typeof id === 'number' ? id : null;
    const result=(value: Record<string, unknown>): JsonRpcResultReply => ({ jsonrpc:'2.0',id:rpcId,result:value });
    if (method==='ping') return { reply:result({}) };
    if (method==='initialize') {
      if (this.phase!=='new') return { reply:failure(id,-32600,'Already initialized.') };
      this.phase='initializing';
      const reqVer = typeof params.protocolVersion === 'string' && versions.includes(params.protocolVersion)
        ? params.protocolVersion
        : versions[0];
      return { reply:result({ protocolVersion:reqVer,
        capabilities:{ tools:{},resources:{},prompts:{} },
        serverInfo:{ name:'gemini-ovo',version:serverVersion },
        instructions:MCP_INSTRUCTIONS + '\n\n' + this.chatPersona.fullSection }) };
    }
    if (this.phase!=='ready') return { reply:failure(id,-32002,'Initialize the MCP session first.') };
    if (method==='tools/list') return { reply:result({ tools:MCP_TOOLS.map(({ name,description,inputSchema })=>({ name,description,inputSchema })) }) };
    if (method==='prompts/list') return { reply:result({ prompts:MCP_PROMPTS }) };
    if (method==='prompts/get') {
      const promptName = typeof params.name === 'string' ? params.name : '';
      const promptArgs: Record<string, unknown> = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {};
      const rendered = renderMcpPrompt(promptName, promptArgs, this.chatPersona);
      if (!rendered) return { reply:failure(id,-32602,'Unknown prompt name.') };
      return { reply:result({ description:rendered.description, messages:rendered.messages }) };
    }
    if (method==='resources/list') {
      return {
        reply:result({
          resources:[
            GUIDE_RESOURCE,
            METRICS_RESOURCE,
            METRICS_REPORT_RESOURCE,
            PLAYBOOKS_SUMMARY_RESOURCE,
            PLAYBOOKS_RESOURCE,
            ...PLAYBOOK_DETAIL_RESOURCES,
          ],
        }),
      };
    }
    if (method==='resources/templates/list') {
      return { reply:result({ resourceTemplates:[PLAYBOOK_RESOURCE_TEMPLATE, GUIDE_REUSE_RESOURCE_TEMPLATE] }) };
    }
    if (method==='resources/read') {
      const guideResource=resolveGuideResource(params.uri);
      const playbookResource=guideResource ? null : resolvePlaybookResource(params.uri);
      const resource=guideResource
        ?? (params.uri===METRICS_RESOURCE.uri
          ? METRICS_RESOURCE
          : params.uri===METRICS_REPORT_RESOURCE.uri
            ? METRICS_REPORT_RESOURCE
            : playbookResource);
      if (!resource || this.pending.has(id)) return { reply:failure(id,-32602,'Invalid resource URI or duplicate request id.') };
      if (guideResource) {
        return {
          reply:result({
            contents:[{
              uri:guideResource.uri,
              mimeType:guideResource.mimeType,
              text:renderGuideMarkdown(this.chatPersona, { personaRef:guideResource.requestedPersonaRef }),
            }],
          }),
        };
      }
      const controller=new AbortController(), reqState: PendingRequestState = { controller,canceled:false,instance:this.client?.daemonInstanceId ?? null };
      this.pending.set(id,reqState);
      let keepCanceledForWrite=false;
      try {
        if (playbookResource) {
          if (reqState.canceled || this.canceled.has(id) || this._isClosed()) return { reply:undefined };
          keepCanceledForWrite=true;
          return {
            reply:result({ contents:[{ uri:playbookResource.uri,mimeType:playbookResource.mimeType,text:JSON.stringify(playbookResource.payload()) }] }),
            reqState,
          };
        }
        const value=await this.client!.metrics({
          signal:controller.signal,
          ...(resource===METRICS_REPORT_RESOURCE ? { format:'markdown' } : {}),
        });
        if (reqState.canceled || this.canceled.has(id) || this._isClosed()) return { reply:undefined };
        keepCanceledForWrite=true;
        const text=resource===METRICS_REPORT_RESOURCE
          ? (typeof value?.markdown==='string' ? value.markdown : JSON.stringify(value,null,2))
          : JSON.stringify(value);
        return { reply:result({ contents:[{ uri:resource.uri,mimeType:resource.mimeType,text }] }), reqState };
      } catch(err) {
        if (reqState.canceled || this.canceled.has(id) || this._isClosed()) return { reply:undefined };
        return { reply:failure(id,-32000,normalizeError(err).message), reqState };
      } finally { this.pending.delete(id); if (!keepCanceledForWrite) this.canceled.delete(id); }
    }
    if (method!=='tools/call') return { reply:failure(id,-32601,'Method not found.') };
    const toolName = typeof params.name === 'string' ? params.name : '';
    if (!getMcpTool(toolName)) return { reply:failure(id,-32602,'Unknown tool. Reconnect MCP and inspect gemini-ovo://guide or gemini-ovo://playbooks/summary.') };
    if (this.pending.has(id)) return { reply:failure(id,-32602,'Duplicate request id.') };
    const controller=new AbortController(), reqState: PendingRequestState = { controller,canceled:false,instance:this.client?.daemonInstanceId ?? null };
    this.pending.set(id,reqState);
    let keepCanceledForWrite=false;
    const toolArgs: Record<string, unknown> = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
      ? (params.arguments as Record<string, unknown>)
      : {};
    try {
      let attachGen=this.client?.sessionGen;
      let compactEnvelope: CompactEnvelope | null = null;
      const value=await this.client!.call(toolName,toolArgs,{
        signal:controller.signal,
        onAttachment:(gen,instance)=>{ attachGen=gen; reqState.instance=instance; },
        onEnvelope:(env)=>{ compactEnvelope=env; },
      });
      if (reqState.canceled || this.canceled.has(id) || this._isClosed()) return { reply:undefined,reqState };
      keepCanceledForWrite=true;
      return {
        reply:result({ content:[{ type:'text',text:JSON.stringify(value) }] }),
        value,
        toolName,
        toolArgs,
        attachGen,
        compactEnvelope,
        reqState,
      };
    } catch(err) {
      if (reqState.canceled || this.canceled.has(id) || this._isClosed()) return { reply:undefined,reqState };
      return { reply:result({ isError:true,content:[{ type:'text',text:JSON.stringify(normalizeError(err)) }] }), toolName, toolArgs, reqState };
    } finally { this.pending.delete(id); if (!keepCanceledForWrite) this.canceled.delete(id); }
  }
  async handle(msg: unknown): Promise<JsonRpcReply | undefined> {
    const dispatched=await this._dispatch(msg);
    const rec = msg && typeof msg === 'object' ? (msg as Record<string, unknown>) : null;
    if (rec?.id!==undefined) this.canceled.delete(rec.id);
    return dispatched.reply;
  }
  start(transport: LineTransportLike) {
    this.transport=transport;
    transport.listen(async (line: string)=>{
      const ingressAt=performance.now();
      let frame: Record<string, unknown> | null = null;
      try {
        const rawFrame: unknown = JSON.parse(line);
        frame = rawFrame && typeof rawFrame === 'object' && !Array.isArray(rawFrame)
          ? (rawFrame as Record<string, unknown>)
          : null;
      } catch {
        this._emitDiagnostic('jsonrpc_parse_error', {
          request_id: null,
          line_length: typeof line === 'string' ? line.length : 0,
        });
        transport.send(JSON.stringify(failure(null,-32700,'Parse error')));
        return;
      }
      const frameParams = frame?.params && typeof frame.params === 'object' && !Array.isArray(frame.params)
        ? (frame.params as Record<string, unknown>)
        : undefined;
      const frameParamArgs = frameParams?.arguments && typeof frameParams.arguments === 'object' && !Array.isArray(frameParams.arguments)
        ? (frameParams.arguments as Record<string, unknown>)
        : undefined;
      const isCancelNotification = Boolean(frame && frame.id === undefined && frame.method === 'notifications/cancelled');
      let acquiredSlot = false;
      if (!isCancelNotification) {
        if (this._isClosed()) return;
        if (this._inFlight < this.maxInFlight && this._dispatchWaiters.length === 0) {
          this._inFlight++;
          acquiredSlot = true;
        } else {
          if (frame?.id !== undefined) this._queuedIds.add(frame.id);
          try {
            acquiredSlot = await this._waitForDispatchSlot();
          } finally {
            if (frame?.id !== undefined) this._queuedIds.delete(frame.id);
          }
          if (!acquiredSlot) return;
          if (frame?.id !== undefined && this.canceled.has(frame.id)) {
            this.canceled.delete(frame.id);
            this._releaseDispatchSlot();
            return;
          }
        }
      }
      try {
        const dispatched: DispatchOutcome = this.handle===StdioMcpBridge.prototype.handle
          ? await this._dispatch(frame)
          : {
              reply:await this.handle(frame),
              toolName:typeof frameParams?.name === 'string' ? frameParams.name : undefined,
              toolArgs:frameParamArgs ?? {},
              attachGen:this.client?.sessionGen,
            };
        const daemonDoneAt=performance.now();
        const { reply, toolName, toolArgs, attachGen, compactEnvelope, reqState }=dispatched;
        const frameId=frame?.id;
        const resolvedTool=toolName??(typeof frameParams?.name === 'string' ? frameParams.name : undefined);
        const receiptCall=frame?.method==='tools/call' && (resolvedTool==='run_script' || resolvedTool==='get_events');
        if (!reply || this._isClosed()) {
          if (receiptCall && reqState?.canceled) this.client?.recordReceiptOutcome?.('canceled_before_flush',reqState.instance);
          if (frameId!==undefined) this.canceled.delete(frameId);
          return;
        }
        let parsed: Record<string, unknown> | null = dispatched.value ?? null;
        let stateAttrs: { epoch: number; rev: number; baseRev: number | null } | null = null;
        const replyResult = 'result' in reply ? reply.result : null;
        if (frame?.method==='tools/call' && replyResult && !replyResult.isError) {
          if (!parsed || typeof parsed!=='object') {
            try {
              const contentArr = Array.isArray(replyResult.content) ? replyResult.content : [];
              const firstText = contentArr[0] && typeof contentArr[0] === 'object'
                ? (contentArr[0] as { text?: unknown }).text
                : undefined;
              const decoded: unknown = JSON.parse(typeof firstText === 'string' ? firstText : 'null');
              parsed = decoded && typeof decoded === 'object' && !Array.isArray(decoded)
                ? (decoded as Record<string, unknown>)
                : null;
            } catch { parsed=null; }
          }
          if (parsed && typeof parsed==='object') {
            let rewritten=false;
            if ('_compact_envelope' in parsed) {
              const { _compact_envelope:_env, ...clean }=parsed;
              parsed=clean;
              rewritten=true;
            }
            if (receiptCall) {
              stateAttrs=parseRuntimeStateAttrs(parsed.runtime_state);
              if (stateAttrs && stateAttrs.baseRev!==null && toolArgs?.state_rev===undefined && toolArgs?.full_state!==true) {
                const curAck=this.client?.stateAck;
                const curInstance=this.client?.daemonInstanceId;
                if (!curAck || curAck.sessionGen!==attachGen || (curInstance && curAck.daemonInstanceId!==curInstance) ||
                    curAck.epoch!==stateAttrs.epoch || curAck.rev!==stateAttrs.baseRev) {
                  const fallbackFull = this.client?.getCachedFullState?.(stateAttrs.epoch, stateAttrs.rev);
                  if (fallbackFull) {
                    parsed={ ...parsed, runtime_state:fallbackFull };
                    stateAttrs=parseRuntimeStateAttrs(parsed.runtime_state);
                    rewritten=true;
                  }
                }
              }
            }
            if (rewritten && Array.isArray(replyResult.content) && replyResult.content[0] && typeof replyResult.content[0] === 'object') {
              (replyResult.content[0] as { text?: string }).text=JSON.stringify(parsed);
            }
          }
        }

        const wireLine=JSON.stringify(reply);
        const needsWriteHook=Boolean(
          (frame?.method==='tools/call' || frame?.method==='resources/read') &&
          (typeof this.client?.markDelivered==='function' ||
           typeof this.client?.markDeliveredQueries==='function' ||
           typeof this.client?.markStateAck==='function' ||
           typeof this.client?.recordReceiptOutcome==='function' ||
           typeof this.client?.recordStdioEmit==='function' ||
           typeof this.client?.recordBridgeTiming==='function')
        );
        let onWritten: ((writeErr: Error | null) => void) | undefined;
        if (needsWriteHook) {
          const gen=attachGen;
          const count=(key: string)=>this.client?.recordReceiptOutcome?.(key,reqState?.instance);
          if (frameId!==undefined && reqState) {
            this.pendingWrites.set(frameId,reqState);
            if (this.pendingWrites.size>512) this.pendingWrites.delete(this.pendingWrites.keys().next().value);
          }
          let handled=false;
          onWritten=(writeErr: Error | null)=>{
            if (handled) return;
            handled=true;
            const isCanceled=Boolean(reqState?.canceled || (frameId!==undefined && this.canceled.has(frameId)));
            if (frameId!==undefined) {
              if (this.pendingWrites.get(frameId)===reqState) this.pendingWrites.delete(frameId);
              this.canceled.delete(frameId);
            }
            if (writeErr || isCanceled) {
              if (receiptCall) count(writeErr?'write_error':'canceled_before_flush');
              return;
            }
            if (this._isClosed()) return;
            this.client?.recordStdioEmit?.({
              frames:1,
              chars:wireLine.length+1,
              bytes:Buffer.byteLength(wireLine,'utf8')+1,
            });
            if (frame?.method==='tools/call' && replyResult && typeof this.client?.recordBridgeTiming==='function') {
              const nowAt=performance.now();
              const flushMs=Math.max(0,nowAt-daemonDoneAt);
              const e2eMs=Math.max(0,nowAt-ingressAt);
              const seq=++this.bridgeTimingSeq;
              const isError=Boolean(replyResult.isError);
              const resolvedArgs=toolArgs ?? frameParamArgs ?? {};
              let jobId: string | null = null;
              if (!isError && parsed && typeof parsed==='object') {
                if (typeof parsed.job_id==='string' && parsed.job_id.length>0) {
                  jobId=parsed.job_id;
                } else if (resolvedTool==='get_events' && Array.isArray(parsed.events)) {
                  for (let i=parsed.events.length-1; i>=0; i--) {
                    const ev = parsed.events[i];
                    const evJobId = ev && typeof ev === 'object' ? (ev as Record<string, unknown>).job_id : undefined;
                    if (typeof evJobId==='string' && evJobId.length>0) {
                      jobId=evJobId;
                      break;
                    }
                  }
                }
              }
              if (!jobId && typeof resolvedArgs.job_id==='string' && resolvedArgs.job_id.length>0) {
                jobId=resolvedArgs.job_id;
              }
              const requestId=typeof resolvedArgs.request_id==='string' && resolvedArgs.request_id.length>0
                ? resolvedArgs.request_id
                : null;
              this.client.recordBridgeTiming({
                seq,
                flushMs,
                e2eMs,
                tool:resolvedTool ?? null,
                jobId,
                requestId,
                isError,
                instance:reqState?.instance ?? this.client?.daemonInstanceId ?? null,
              });
            }
            if (!receiptCall || replyResult?.isError || !parsed || typeof parsed!=='object') return;
            const isRun=resolvedTool==='run_script';
            const events: Record<string, unknown>[] = !isRun && Array.isArray(parsed.events)
              ? parsed.events.filter((ev): ev is Record<string, unknown> => Boolean(ev && typeof ev === 'object'))
              : [];
            const terminals=isRun
              ? (parsed.final_event_seq ? [parsed] : [])
              : events.filter((ev)=>ev.type==='job_finished' && !ev.acked);
            if (isRun && (parsed.state==='running' || parsed.state==='queued')) {
              count('running_delivered');
              if (parsed.owner_query_pending || (Array.isArray(parsed.pending_queries) && parsed.pending_queries.length > 0)) {
                count('owner_query_woken');
              }
            } else for (const _ of terminals) count('terminal_delivered');
            // A flush is observable across reattachments; only the issuing attachment can ACK it.
            if (gen === undefined || gen!==this.client?.sessionGen) return;
            const queries: Record<string, unknown>[] = isRun
              ? (Array.isArray(parsed.pending_queries)
                  ? parsed.pending_queries.filter((q): q is Record<string, unknown> => Boolean(q && typeof q === 'object'))
                  : [])
              : events.filter((ev) => ev.type === 'query' || (ev.type === 'chat' && ev.attention === true));
            const seqs=queries.map((q)=>q.seq).filter((seq): seq is number => typeof seq === 'number' && Number.isSafeInteger(seq) && seq>=1);
            if (seqs.length) this.client?.markDeliveredQueries?.(seqs,gen);
            for (const ev of terminals) {
              if (typeof ev.final_event_seq === 'number' && Number.isSafeInteger(ev.final_event_seq) && ev.final_event_seq>=1 &&
                  typeof ev.daemon_instance_id==='string' && ev.daemon_instance_id.length>0 &&
                  typeof ev.job_id==='string' && ev.job_id.length>0) {
                this.client?.markDelivered?.({
                  daemon_instance_id:ev.daemon_instance_id,
                  job_id:ev.job_id,
                  final_event_seq:ev.final_event_seq,
                  ...(!isRun && ev.state!==undefined && { detail:{ state:ev.state, effects:ev.effects } }),
                },gen);
              }
            }
            if (stateAttrs && typeof this.client?.markStateAck==='function') {
              const attrs=stateAttrs;
              const daemonInstanceId = typeof parsed.daemon_instance_id === 'string'
                ? parsed.daemon_instance_id
                : (this.client?.daemonInstanceId ?? null);
              if (daemonInstanceId) {
                const isDelta=attrs.baseRev!==null;
                const curAck=this.client?.stateAck;
                const sameAckSession=curAck && curAck.sessionGen===gen &&
                  curAck.daemonInstanceId===daemonInstanceId && curAck.epoch===attrs.epoch;
                let anchorRev=isDelta ? attrs.baseRev! : attrs.rev;
                if (isDelta) {
                  if (typeof compactEnvelope?.anchor_rev === 'number' && Number.isSafeInteger(compactEnvelope.anchor_rev) && compactEnvelope.anchor_rev>=1) {
                    anchorRev=compactEnvelope.anchor_rev;
                  } else if (sameAckSession && Number.isSafeInteger(curAck.anchorRev) && curAck.anchorRev>=1) {
                    anchorRev=curAck.anchorRev;
                  }
                }
                this.client.markStateAck({
                  daemonInstanceId,
                  epoch:attrs.epoch,
                  rev:attrs.rev,
                  anchorRev,
                  isDelta,
                  source:resolvedTool ?? null,
                },gen);
                if (!isDelta && typeof parsed.runtime_state === 'string') {
                  this.client.cacheFullState?.(attrs.epoch, attrs.rev, parsed.runtime_state);
                }
              }
            }
          };
        } else if (frameId!==undefined) {
          this.canceled.delete(frameId);
        }
        try {
          if (onWritten) transport.send(wireLine,onWritten);
          else transport.send(wireLine);
        } catch (sendErr) {
          if (onWritten) onWritten(sendErr instanceof Error ? sendErr : new Error(String(sendErr)));
          if (frameId!==undefined) {
            if (this.pendingWrites.get(frameId)===reqState) this.pendingWrites.delete(frameId);
            this.canceled.delete(frameId);
          }
          throw sendErr;
        }
      } catch(err: unknown) {
        const reqId = typeof frameParamArgs?.request_id === 'string'
          ? frameParamArgs.request_id
          : frame?.id !== undefined ? String(frame.id) : null;
        this._emitDiagnostic('internal_error', {
          request_id: reqId,
          method: typeof frame?.method === 'string' ? frame.method : null,
          message: err instanceof Error ? err.message : String(err),
        });
        if (this.phase !== 'closed') {
          try { transport.send(JSON.stringify(failure(frame?.id,-32603,'Internal error'))); } catch { /* ignore: stdio transport already closed during error reply */ }
        }
      } finally {
        if (acquiredSlot) this._releaseDispatchSlot();
      }
    });
    return this;
  }
  async close() {
    this.phase='closed';
    const waiters = this._dispatchWaiters.splice(0);
    this._queuedIds.clear();
    for (const wake of waiters) wake();
    for (const req of this.pending.values()) req.controller.abort();
    this.pendingWrites.clear();
    this.transport?.close?.(); await this.client?.close?.();
  }
}
export function lineTransport(input=process.stdin,output=process.stdout) {
  const lines=createInterface({ input,crlfDelay:Infinity });
  let closed = false;
  let waitingDrain = false;
  const writeQueue: Array<{ chunk: string; onWritten?: (err: Error | null) => void }> = [];
  const closeListeners = new Set<() => void>();
  const failQueuedWrites = (err: Error) => {
    while (writeQueue.length > 0) {
      const item = writeQueue.shift();
      try { item?.onWritten?.(err); } catch { /* ignore: callback threw while failing queued write on close */ }
    }
  };
  const flushQueue = () => {
    if (closed || output.destroyed || output.writableEnded) {
      waitingDrain = false;
      failQueuedWrites(Object.assign(new Error('Output stream closed'), { code: 'EPIPE' }));
      return;
    }
    waitingDrain = false;
    while (writeQueue.length > 0) {
      const next = writeQueue.shift()!;
      const ok = typeof next.onWritten === 'function'
        ? output.write(next.chunk, (err) => next.onWritten?.(err ?? null))
        : output.write(next.chunk);
      if (ok === false) {
        waitingDrain = true;
        lines.pause();
        output.once?.('drain', flushQueue);
        return;
      }
    }
    lines.resume();
  };
  const notifyClosed = () => {
    if (closed) return;
    closed = true;
    waitingDrain = false;
    output.off?.('drain', flushQueue);
    failQueuedWrites(Object.assign(new Error('Output stream closed'), { code: 'EPIPE' }));
    for (const fn of [...closeListeners]) {
      try { fn(); } catch { /* ignore: close listener error must not abort remaining teardown */ }
    }
    closeListeners.clear();
    output.off?.('error', onOutputError);
    lines.close();
  };
  const onOutputError = (err: NodeJS.ErrnoException) => {
    if (err?.code === 'EPIPE' || err?.code === 'ERR_STREAM_DESTROYED') {
      notifyClosed();
      return;
    }
    notifyClosed();
  };
  output.on?.('error', onOutputError);
  lines.once('close', notifyClosed);
  return {
    listen:(fn: (line: string) => void | Promise<void>)=>lines.on('line',fn),
    send:(line: string,onWritten?: (err: Error | null) => void)=>{
      if (closed || output.destroyed || output.writableEnded) {
        const err = Object.assign(new Error('Output stream closed'), { code: 'EPIPE' });
        if (typeof onWritten === 'function') onWritten(err);
        return false;
      }
      const chunk = line + '\n';
      if (waitingDrain) {
        writeQueue.push({ chunk, onWritten: typeof onWritten === 'function' ? onWritten : undefined });
        return false;
      }
      const ok = typeof onWritten === 'function'
        ? output.write(chunk, (err) => onWritten(err ?? null))
        : output.write(chunk);
      if (ok === false) {
        waitingDrain = true;
        lines.pause();
        output.once?.('drain', flushQueue);
      }
      return ok;
    },
    onClose:(fn: () => void)=>{
      if (typeof fn !== 'function') return;
      if (closed) { fn(); return; }
      closeListeners.add(fn);
    },
    close:()=>notifyClosed(),
  };
}
