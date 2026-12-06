import {
  LIMITS, SCRIPT_CAPABILITIES, WRITE_CAPABILITY_IDS, validateCapabilityArgs, normalizeError,
  ERROR_CODES as E, ContractError, EFFECT_CERTAINTY as FX, JOB_STATES as J, classifyReceipt,
} from '../contracts/index.js';
import { ChildProcessEngine } from './engine-port.js';
import { assertNoModuleImports, loadPlaybookRuntime, validatePlaybookId, type PlaybookOverrideDetail } from './playbook-loader.js';

const kinds = new Map(SCRIPT_CAPABILITIES.map(c => [c.id,c.kind]));
const position=(p: any)=>p && [p.x,p.y,p.z].every(Number.isFinite) ? {x:p.x,y:p.y,z:p.z} : undefined;
const posOf=(a: any)=>position(a)??position(a?.pos)??position(a?.aim?.pos)??position(a?.to)??position(a?.near)??position(a?.awayFrom)??position(a?.at)??
  position(a?.origin)??position(a?.target)??(a?.cells?.length===1 ? position(a.cells[0]) : undefined);
const cellKeyOf=(p: any)=>`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
function notSentTargetKey(id: any, validArgs: any) {
  const a = validArgs && typeof validArgs === 'object' ? validArgs : {};
  if (id === 'mc.move') {
    if (a.entityId != null) return JSON.stringify([id, 'entity', a.entityId, a.range, a.leash]);
    if (a.awayFrom) return JSON.stringify([id, 'awayFrom', a.awayFrom, a.distance, a.leash]);
    return JSON.stringify([id, a.near ? 'near' : 'to', a.near ?? a.to, a.range, a.leash]);
  }
  if (id === 'mc.attack' || id === 'mc.use') {
    const entityId = a.entityId ?? a.aim?.entityId;
    if (entityId != null) return JSON.stringify([id, 'ent', entityId]);
    if (id === 'mc.attack' && a.target != null) return JSON.stringify([id, 'ent', a.target]);
  }
  if (id === 'mc.dig' || id === 'mc.use') {
    const p = posOf(a) ?? position(a.aim?.fluidSource) ?? position(a.aim?.point);
    if (p) return JSON.stringify([id, 'pos', cellKeyOf(p)]);
  }
  if (id === 'mc.window') {
    const winId = a.windowId ?? a.window?.id ?? null;
    const winGen = a.generation ?? a.window?.generation ?? null;
    if (winId == null || winGen == null) return null;
    return JSON.stringify([
      id,
      'win',
      winId,
      winGen,
      a.action ?? '',
      a.slot ?? null,
      a.from ?? null,
      a.to ?? a.dest ?? null,
      a.count ?? null,
      a.item ?? null,
      a.button ?? null,
      a.mode ?? null,
    ]);
  }
  if (id === 'mc.equip' || id === 'mc.drop') {
    return JSON.stringify([id, 'item', a.item ?? a.slot ?? a.from ?? a.action ?? '']);
  }
  return JSON.stringify([id]);
}
const CONFIRMED_FIELDS=['obtained','broken','crafted','placed','confirmedHits'];
const SUM_FIELDS=[...CONFIRMED_FIELDS,'hits'];
const NUMERIC_TOTALS=['confirmed'];
const STATE_FIELDS=['status','reason','retryOn','remaining','missing','at','blocker'];
const SPATIAL_ARG_KEYS=new Set(['pos','to','near','awayFrom','origin','target','cells','aim','entityId']);
const hasUnresolvedMutation=(op: any, receipt?: any)=>Boolean(op.mutationRecord?.hasPendingMutation() ||
  op.hasActiveWriteFence?.() || receipt?.hasPendingMutation || receipt?.cursorUnknown ||
  receipt?.pendingWrite || receipt?.fenced || receipt?.fencedCells?.length || (receipt?.reason==='write_fence' && classifyReceipt(receipt).isUnknown) ||
  ((receipt?.dispatch==='sent' || receipt?.dispatch==='inDoubt') && classifyReceipt(receipt).isUnknown));
const hasValue=(v: any)=>v!=null && (typeof v==='object'?Object.keys(v).length>0:Boolean(v));
const DIAGNOSTIC_FIELDS=['retryOn','remaining','missing','at','blocker'];
export function classifyDiagnosticRow(row: any) {
  if (typeof row==='string' || row.error || row.errors || row.code || row.omitted != null ||
      row.effects===FX.UNKNOWN || row.dispatch==='inDoubt' || row.status==='interrupted' ||
      row.status==='unconfirmed' || row.unconfirmed != null || row.ticket_id || row.tickets?.length) return 'hard';
  const isBenignAttackNoTarget =
    row.id === 'mc.attack' &&
    (row.status === undefined || row.status === 'ok') &&
    row.reason === 'no_target' &&
    (!row.hits || row.hits === 0);
  const isSuccessfulPickup = row.id === 'mc.move' && row.status === 'ok' &&
    row.reached === true && row.obtained > 0 && row.reason === 'collected';
  const diagnostic=Boolean(!isBenignAttackNoTarget && !isSuccessfulPickup && hasValue(row.reason) ||
    row.effects && row.effects!==FX.CONFIRMED || row.reached===false || row.partial===true ||
    row.confirmed===false || row.recovered_blocked || ['blocked','partial','recovered'].includes(row.status) ||
    DIAGNOSTIC_FIELDS.some(k=>hasValue(row[k])));
  if (!diagnostic) return 'clean';
  return kinds.has(row.id) && (row.reason || row.status) ? 'soft' : 'diagnostic';
}
export const hasLedgerDiagnostic=(row: any)=>classifyDiagnosticRow(row)!=='clean';
export const isHardLedgerDiagnostic=(row: any)=>classifyDiagnosticRow(row)==='hard';
export const isSoftLedgerDiagnostic=(row: any)=>classifyDiagnosticRow(row)==='soft';
export function readDiagnosticRows(receipt: any) {
  if (receipt.stderrRows) return receipt.stderrRows;
  if (typeof receipt.stderr!=='string') return [];
  return receipt.stderr.split('\n').map((line: any)=>line.trim()).filter(Boolean).map((line: any)=>{
    try {
      const row=JSON.parse(line);
      if (row && typeof row==='object' && !Array.isArray(row)) return row;
    } catch { /* Older or custom runners can emit plain stderr. */ }
    return line;
  });
}
export const renderDiagnosticRows=(rows: any)=>rows.map((row: any)=>typeof row==='string' ? row : JSON.stringify(row)).join('\n');
const worseEffects=(a: any,b: any)=>a===FX.UNKNOWN||b===FX.UNKNOWN?FX.UNKNOWN:a===FX.PARTIAL||b===FX.PARTIAL?FX.PARTIAL:b??a;
function compactArgs(a: Record<string, any> = {}) {
  const out: Record<string, any> = {};
  for (const k of ['action','via','block','item','input','ore','material','species','target','ticket','for','count','player'])
    if (typeof a[k]==='string' || typeof a[k]==='number') out[k]=a[k];
  if (a.want) out.want=a.want;
  if (posOf(a)) out.pos=posOf(a);
  return out;
}
function summary(id: any,args: any,v: any) {
  const out={id,...args};
  for (const k of ['obtained','broken','crafted','reached','equipped','hits','confirmedHits','killCredit','placed',
    'unconfirmed','partial','confirmedProgress','firstBlocker','ticket_id','tickets',...NUMERIC_TOTALS,...STATE_FIELDS])
    if (v?.[k]!==undefined) out[k]=v[k];
  if (v?.diagnosis?.blocker!=null) out.blocker??=v.diagnosis.blocker;
  if (v?.diagnosis?.reason!=null) out.reason??=v.diagnosis.reason;
  out.effects=classifyReceipt(v).isUnknown ? FX.UNKNOWN : (v?.effects??FX.CONFIRMED);
  return out;
}
function cleanKeyArgs(args: any) {
  if (!args || typeof args !== 'object') return args;
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(args)) {
    if (!SPATIAL_ARG_KEYS.has(k)) out[k] = v;
  }
  return out;
}
function okKey(args: any,row: any) {
  const isCleanOk=!row.error && row.effects===FX.CONFIRMED && !hasLedgerDiagnostic(row);
  const keyArgs=isCleanOk ? cleanKeyArgs(args) : args;
  return JSON.stringify([row.id,keyArgs,typeof row.confirmed,row.status,row.reason,row.retryOn,row.missing,
    typeof row.remaining==='object'?row.remaining:null,row.at,row.blocker,row.reached,row.partial,row.effects,row.unconfirmed]);
}
function failureEffects(writeStarted: any,error: any,detail: any) {
  if (!writeStarted) return FX.CONFIRMED;
  if (classifyReceipt(detail).isUnknown || error.code===E.UNCONFIRMED_EFFECT) return FX.UNKNOWN;
  if (detail.effects===FX.PARTIAL) return FX.PARTIAL;
  if (detail.wholeCallNotSent===true) return FX.CONFIRMED;
  // notSent fences one physical step, not the earlier steps of a compound write.
  return detail.dispatch!=='notSent' && detail.effects===FX.CONFIRMED ? FX.CONFIRMED : FX.PARTIAL;
}
function addConfirmedTotals(totals: any,src: any) {
  for (const field of CONFIRMED_FIELDS) {
    const v=src[field], key=field==='confirmedHits' ? 'hits' : field;
    const n=Number.isFinite(v) ? v : v===true ? 1 : 0;
    if (n>0) totals[key]=(totals[key]??0)+n;
  }
  for (const key of NUMERIC_TOTALS) {
    if (Number.isFinite(src[key]) && src[key]>0) totals[key]=(totals[key]??0)+src[key];
  }
}
function mergeUnconfirmed(a: any,b: any) {
  if (a===undefined) return b;
  if (b===undefined) return a;
  const list=[...(Array.isArray(a)?a:[a]),...(Array.isArray(b)?b:[b])];
  const seen=new Set(), unique=[];
  for (const item of list) {
    const k=JSON.stringify(item);
    if (!seen.has(k)) { seen.add(k); unique.push(item); }
  }
  return unique.length===1 ? unique[0] : unique;
}
function mergeRecords(tail: any,next: any) {
  const merged={ ...tail,...next,effects:worseEffects(tail.effects,next.effects) };
  if (next.error) {
    merged.error=tail.error??next.error;
    merged.count=(tail.count??1)+1;
    merged.firstPos=tail.firstPos??next.firstPos;
    merged.lastPos=next.lastPos??tail.lastPos;
    merged.hint=next.hint??tail.hint;
  } else {
    merged.calls=(tail.calls??1)+1;
    const tPos=tail.firstPos??tail.pos;
    const nPos=next.lastPos??next.pos;
    if (tPos!==undefined || nPos!==undefined) {
      merged.firstPos=tPos??nPos;
      merged.lastPos=nPos??tPos;
      delete merged.pos;
    }
  }
  if (tail.recovered_blocked || next.recovered_blocked) {
    const combined=Object.create(null);
    for (const src of [tail.recovered_blocked, next.recovered_blocked]) {
      if (!src) continue;
      for (const [k, v] of Object.entries(src)) {
        if (typeof v === 'number' && Number.isFinite(v)) combined[k] = (combined[k] ?? 0) + v;
      }
    }
    merged.recovered_blocked=combined;
  }
  for (const k of SUM_FIELDS) {
    const a=tail[k], b=next[k];
    const numA=typeof a==='number'?a:a===true?1:null;
    const numB=typeof b==='number'?b:b===true?1:null;
    if (numA!==null || numB!==null) merged[k]=(numA??0)+(numB??0);
  }
  for (const k of NUMERIC_TOTALS) {
    if (typeof tail[k]==='number' && typeof next[k]==='number') merged[k]=tail[k]+next[k];
  }
  if (typeof tail.confirmed==='boolean' && typeof next.confirmed==='boolean') merged.confirmed=tail.confirmed && next.confirmed;
  for (const k of STATE_FIELDS) if (next[k]==null && tail[k]!=null) merged[k]=tail[k];
  const unconfirmed=mergeUnconfirmed(tail.unconfirmed,next.unconfirmed);
  if (unconfirmed!==undefined) merged.unconfirmed=unconfirmed;
  return merged;
}
const clip=(s: any,n: any)=>typeof s==='string' && s.length>n ? s.slice(0,Math.max(0,n-3))+'...' : s;
function fitRecord(record: any,cap: any) {
  const full=typeof record==='string' ? record : JSON.stringify(record);
  const fitted=(value: any,line: any)=>({value,line,truncatedChars:full.length-line.length});
  if (cap<2) return fitted(null,'');
  if (full.length<=cap) return fitted(record,full);
  if (typeof record==='string') {
    const line=clip(record,cap);
    return fitted(line,line);
  }
  const trim=(obj: any)=>JSON.stringify(obj);
  const candidate={ ...record };
  if (candidate.error) candidate.error={ code:candidate.error.code, message:clip(candidate.error.message,80) };
  if (candidate.hint) candidate.hint=clip(candidate.hint,80);
  if (candidate.reason) candidate.reason=clip(candidate.reason,80);
  if (Array.isArray(candidate.unconfirmed) && candidate.unconfirmed.length>4) {
    const n=candidate.unconfirmed.length;
    candidate.unconfirmed=[...candidate.unconfirmed.slice(0,2),'+'+(n-4)+' omitted',...candidate.unconfirmed.slice(-2)];
  }
  if (Array.isArray(candidate.remaining) && candidate.remaining.length>4) {
    const n=candidate.remaining.length;
    candidate.remaining=[...candidate.remaining.slice(0,2),'+'+(n-4)+' omitted',...candidate.remaining.slice(-2)];
  }
  let line=trim(candidate);
  if (line.length<=cap) return fitted(candidate,line);
  delete candidate.hint; delete candidate.firstPos; delete candidate.lastPos;
  if (candidate.error) candidate.error={ code:candidate.error.code, message:clip(candidate.error.message,28) };
  line=trim(candidate);
  if (line.length<=cap) return fitted(candidate,line);
  const minimal: Record<string, any>={};
  if (candidate.error) candidate.error={code:candidate.error.code};
  for (const k of ['error','code','effects','status','id','ticket_id','tickets','unconfirmed','at','retryOn','remaining','missing','blocker','firstBlocker',
    'reason',...NUMERIC_TOTALS,'count','calls','pos','omitted','errors','confirmedProgress','recovered_blocked']) {
    if (candidate[k]==null) continue;
    minimal[k]=candidate[k];
    if (trim(minimal).length>cap) {
      // Keep an actual cell/item when a long list or deficit map cannot fit.
      if (Array.isArray(candidate[k]) && candidate[k].length) minimal[k]=candidate[k].slice(0,1);
      else if (k==='missing' && typeof candidate[k]==='object') minimal[k]=Object.fromEntries(Object.entries(candidate[k]).slice(0,1));
      if (trim(minimal).length>cap) delete minimal[k];
    }
  }
  line=trim(minimal);
  return fitted(minimal,line);
}
export class DiagnosticLedger {
  limit: number;
  rows: any[];
  size: number;
  omitted: number;
  chars: number;
  evictedProgress: Record<string, number>;
  evictedUnconfirmed: any[];
  evictedErrors: Record<string, number>;
  evictedEffects: string;

  constructor(limit: number) {
    this.limit=limit; this.rows=[]; this.size=0; this.omitted=0; this.chars=0;
    this.evictedProgress=Object.create(null); this.evictedUnconfirmed=[];
    this.evictedErrors=Object.create(null); this.evictedEffects=FX.CONFIRMED;
  }
  _recordEvicted(record: Record<string, any>) {
    addConfirmedTotals(this.evictedProgress,record);
    if (record.unconfirmed!=null) {
      const items=Array.isArray(record.unconfirmed)?record.unconfirmed:[record.unconfirmed];
      for (const u of items) {
        if (this.evictedUnconfirmed.length<6) this.evictedUnconfirmed.push(u);
      }
    }
    if (record.error?.code) this.evictedErrors[record.error.code]=(this.evictedErrors[record.error.code]??0)+1;
    this.evictedEffects=worseEffects(this.evictedEffects,record.effects);
  }
  _prefix() {
    if (!this.omitted) return null;
    const obj: Record<string, any> = { omitted:this.omitted };
    if (Object.keys(this.evictedProgress).length) obj.confirmedProgress={ ...this.evictedProgress };
    if (this.evictedUnconfirmed.length) obj.unconfirmed=[...this.evictedUnconfirmed];
    if (Object.keys(this.evictedErrors).length) obj.errors={ ...this.evictedErrors };
    if (this.evictedEffects!==FX.CONFIRMED) obj.effects=this.evictedEffects;
    return fitRecord(obj,this.limit);
  }
  add(record: any, key?: string | null, { isClean = false, classification = classifyDiagnosticRow(record) }: Record<string, any> = {}) {
    const soft=classification==='soft' && (record.status==='recovered' ||
      (record.status==='blocked' || record.reached===false) && !record.confirmed && !record.placed && !record.obtained && !record.broken);
    if (soft) {
      key=JSON.stringify(['diag',record.id,record.status,record.reason,record.effects,record.action,record.via]);
      const i=this.rows.findIndex(row=>row.key===key);
      if (i>=0) {
        const [prev]=this.rows.splice(i,1);
        this.size-=prev.line.length+1;
        // Count across different targets without calling any of them recovered.
        // Preserve the first row (including its position and blocker) as evidence.
        const first=prev.record;
        const { recovered_blocked }=mergeRecords(first,record);
        record={...first,calls:(first.calls ?? 1)+(record.calls ?? 1),...(recovered_blocked && {recovered_blocked})};
      }
    } else if (isClean && key) {
      for (let i=this.rows.length-1;i>=0;i--) {
        if (this.rows[i].priority>0) break;
        if (this.rows[i].isClean && this.rows[i].key===key) {
          const [prev]=this.rows.splice(i,1);
          this.size-=prev.line.length+1;
          record=mergeRecords(prev.record,record);
          break;
        }
      }
    } else {
      const tail=this.rows.at(-1);
      if (key && key===tail?.key) {
        this.rows.pop(); this.size-=tail.line.length+1;
        record=mergeRecords(tail.record,record);
      }
    }
    const cap=Math.min(this.limit,LIMITS.STDERR_RECORD_MAX_CHARS);
    if (cap<2) { this.omitted++; this.chars+=JSON.stringify(record).length; this._recordEvicted(record); return; }
    const { value, line, truncatedChars }=fitRecord(record,cap);
    this.chars+=truncatedChars;
    const priority=classification==='hard' ? 2 : classification==='clean' ? 0 : 1;
    const row={ record,value,key,line,priority,isClean };
    this.rows.push(row); this.size+=line.length+1;
    while (this.rows.length) {
      const prefix=this._prefix()?.line;
      const total=(prefix?prefix.length+1:0)+this.size-1;
      if (total<=this.limit) break;
      if (this.rows.length===1) {
        const single=this.rows[0];
        const avail=prefix && this.limit>=prefix.length+40 ? this.limit-prefix.length-1 : this.limit;
        if (single.line.length>avail) {
          const fitted=fitRecord(single.record,avail);
          if (fitted.line && fitted.line!=='{}') {
            this.chars+=single.line.length-fitted.line.length;
            single.line=fitted.line; single.value=fitted.value; this.size=fitted.line.length+1; continue;
          }
        }
        if (single.line.length>this.limit) {
          const fitted=fitRecord(single.record,this.limit);
          this.chars+=single.line.length-fitted.line.length;
          single.line=fitted.line; single.value=fitted.value; this.size=fitted.line.length+1;
        }
        break;
      }
      let victimIdx=-1;
      for (let p=0;p<=2;p++) {
        victimIdx=this.rows.slice(0,-1).findIndex(r=>r.priority<=p);
        if (victimIdx>=0) break;
      }
      if (victimIdx<0) victimIdx=0;
      const [lost]=this.rows.splice(victimIdx,1);
      this.size-=lost.line.length+1; this.omitted++; this.chars+=lost.line.length+1;
      this._recordEvicted(lost.record);
    }
  }
  render() {
    if (!this.rows.length) return '';
    const body=this.rows.map(r=>r.line).join('\n');
    const prefix=this._prefix()?.line;
    if (prefix && prefix.length+1+body.length<=this.limit) return prefix+'\n'+body;
    return body.slice(0,this.limit);
  }
  records() {
    const prefix=this._prefix();
    const rows=this.rows.map(({value})=>value);
    if (prefix?.line && prefix.line.length+this.size<=this.limit) rows.unshift(prefix.value);
    return rows.filter(Boolean);
  }
}

const DEFAULT_QUIESCE_TIMEOUT_MS = 100;
const MAX_QUIESCE_TIMEOUT_MS = 250;
const DEFAULT_MAX_WORKER_RSS_BYTES = 192 * 1024 * 1024;
const DEFAULT_IDLE_TIMEOUT_MS = 25_000;

export class ScriptRunner {
  engine: any;
  wallMs: number;
  idleTimeoutMs: number | null;
  stderrMaxChars: number;
  returnedMaxChars: number;
  quiesceTimeoutMs: number;
  maxWorkerRssBytes: number;
  overrideDir: string | null | undefined;
  onOverrideLoaded: ((details: PlaybookOverrideDetail[]) => void) | null;
  onTrace: ((event: Record<string, unknown>) => void) | null;
  pendingHandoff: Promise<any> | null = null;

  constructor({
    engine=new ChildProcessEngine(),
    wallMs=LIMITS.RUN_SCRIPT_WALL_MS,
    idleTimeoutMs=DEFAULT_IDLE_TIMEOUT_MS,
    stderrMaxChars=LIMITS.STDERR_MAX_CHARS,
    returnedMaxChars=LIMITS.RETURNED_MAX_CHARS,
    quiesceTimeoutMs=DEFAULT_QUIESCE_TIMEOUT_MS,
    maxWorkerRssBytes=DEFAULT_MAX_WORKER_RSS_BYTES,
    overrideDir,
    onOverrideLoaded=null,
    onTrace=null,
  }: Record<string, any>={}) {
    this.engine=engine; this.wallMs=Math.min(wallMs,LIMITS.RUN_SCRIPT_WALL_MS);
    this.idleTimeoutMs=(idleTimeoutMs===null || idleTimeoutMs===0)
      ? null
      : (typeof idleTimeoutMs==='number' && Number.isFinite(idleTimeoutMs) && idleTimeoutMs>0 ? idleTimeoutMs : DEFAULT_IDLE_TIMEOUT_MS);
    this.stderrMaxChars=Math.max(0,Math.min(stderrMaxChars,LIMITS.STDERR_MAX_CHARS));
    this.returnedMaxChars=Number.isSafeInteger(returnedMaxChars) && returnedMaxChars>=16
      ? Math.min(returnedMaxChars,LIMITS.RETURNED_MAX_CHARS)
      : LIMITS.RETURNED_MAX_CHARS;
    this.quiesceTimeoutMs=Number.isFinite(quiesceTimeoutMs) && quiesceTimeoutMs>0
      ? Math.min(quiesceTimeoutMs,MAX_QUIESCE_TIMEOUT_MS)
      : DEFAULT_QUIESCE_TIMEOUT_MS;
    this.maxWorkerRssBytes=Number.isFinite(maxWorkerRssBytes) && maxWorkerRssBytes>0 ? maxWorkerRssBytes : DEFAULT_MAX_WORKER_RSS_BYTES;
    this.overrideDir=overrideDir;
    this.onOverrideLoaded=typeof onOverrideLoaded==='function' ? onOverrideLoaded : null;
    this.onTrace=typeof onTrace==='function' ? onTrace : null;
  }
  close() { return this.engine?.close?.(); }
  // Only a runnable local successor needs to wait for the spare; the receipt is already ready.
  waitForHandoff() { return this.pendingHandoff; }
  run(sourceOrOpts: any, dispatchOrOpts: any, extraOpts = {}) {
    const dispatch = typeof dispatchOrOpts === 'function' ? dispatchOrOpts : (dispatchOrOpts?.dispatch ?? (() => ({})));
    const opts = typeof dispatchOrOpts === 'function' ? extraOpts : (dispatchOrOpts ?? {});
    return this.start(sourceOrOpts, dispatch, opts).done;
  }
  start(sourceOrOpts: any, dispatchOrOpts: any, extraOpts = {}) {
    const dispatch = typeof dispatchOrOpts === 'function' ? dispatchOrOpts : (dispatchOrOpts?.dispatch ?? (() => ({})));
    const opts = typeof dispatchOrOpts === 'function'
      ? extraOpts
      : { ...(dispatchOrOpts && typeof dispatchOrOpts === 'object' ? dispatchOrOpts : {}), ...extraOpts };
    const inv = (sourceOrOpts && typeof sourceOrOpts === 'object' && !Array.isArray(sourceOrOpts))
      ? { ...opts, ...sourceOrOpts }
      : { ...opts, code: sourceOrOpts };

    if (inv.wallMs !== undefined && inv.wallMs !== null) {
      if (typeof inv.wallMs !== 'number' || !Number.isFinite(inv.wallMs) || inv.wallMs < 0) {
        throw new ContractError(E.BAD_ARGUMENT, 'Script "wallMs" must be a non-negative finite number.');
      }
    }
    if (inv.idleTimeoutMs !== undefined && inv.idleTimeoutMs !== null) {
      if (typeof inv.idleTimeoutMs !== 'number' || !Number.isFinite(inv.idleTimeoutMs) || inv.idleTimeoutMs < 0) {
        throw new ContractError(E.BAD_ARGUMENT, 'Script "idleTimeoutMs" must be a non-negative finite number or null.');
      }
    }
    if (inv.returnedMaxChars !== undefined && inv.returnedMaxChars !== null) {
      if (typeof inv.returnedMaxChars !== 'number' || !Number.isSafeInteger(inv.returnedMaxChars) || inv.returnedMaxChars < 16) {
        throw new ContractError(E.BAD_ARGUMENT, 'Script "returnedMaxChars" must be an integer >= 16.');
      }
    }
    const effectiveWallMs = inv.wallMs != null ? Math.min(this.wallMs, inv.wallMs) : this.wallMs;
    const rawIdleTimeoutMs = inv.idleTimeoutMs !== undefined ? inv.idleTimeoutMs : this.idleTimeoutMs;
    const effectiveIdleTimeoutMs = rawIdleTimeoutMs != null && rawIdleTimeoutMs > 0 ? rawIdleTimeoutMs : null;
    const effectiveReturnedMaxChars = inv.returnedMaxChars != null
      ? Math.min(this.returnedMaxChars, inv.returnedMaxChars)
      : this.returnedMaxChars;

    let code;
    let preloadCode = null;
    let preloadHash: string | null = null;
    let preloadTrusted = false;
    let overridesApplied: string[] = [];
    let overrideDetails: PlaybookOverrideDetail[] = [];
    let splitBudgets = false;
    let maxWriteCalls = null;
    let maxReadCalls = null;

    if (inv.playbook !== undefined && inv.playbook !== null) {
      const playbookId = validatePlaybookId(inv.playbook);
      if (inv.code !== undefined && inv.code !== null && String(inv.code).trim() !== '') {
        throw new ContractError(E.BAD_ARGUMENT, 'Cannot specify both "code" and "playbook".');
      }
      const resolvedOverrideDir = inv.overrideDir !== undefined ? inv.overrideDir : this.overrideDir;
      const runtime = loadPlaybookRuntime({ overrideDir: resolvedOverrideDir, playbook: playbookId, mode: 'auto' });
      preloadCode = runtime.preloadCode;
      preloadHash = runtime.preloadHash ?? null;
      preloadTrusted = runtime.preloadTrusted === true;
      overridesApplied = runtime.overridesApplied;
      overrideDetails = runtime.overrideDetails ?? [];
      splitBudgets = true;
      maxWriteCalls = inv.maxWriteCalls ?? (LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_WRITE_CALLS ?? 400);
      maxReadCalls = inv.maxReadCalls ?? (LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_READ_CALLS ?? 1600);
      const runOpts = {
        maxWriteCalls,
        maxReadCalls,
        maxSayCalls: LIMITS.SCRIPT_MAX_SAY_CALLS,
        wallMs: effectiveWallMs,
        ...(inv.runtimeCtx && typeof inv.runtimeCtx === 'object' ? { runtimeCtx: inv.runtimeCtx } : {}),
      };
      code = `return await lib.run(${JSON.stringify(playbookId)},${JSON.stringify(inv.params ?? {})},${JSON.stringify(runOpts)});`;
    } else {
      if (typeof inv.code !== 'string') {
        throw new ContractError(E.BAD_ARGUMENT, 'Script "code" must be a string.');
      }
      code = inv.code;
      const wantsPlaybooks = inv.includePlaybooks === 'auto'
        ? /\blib\b/.test(code)
        : Boolean(inv.includePlaybooks);
      if (wantsPlaybooks) {
        const resolvedOverrideDir = inv.overrideDir !== undefined ? inv.overrideDir : this.overrideDir;
        const runtime = loadPlaybookRuntime({ overrideDir: resolvedOverrideDir, mode: 'all' });
        preloadCode = runtime.preloadCode;
        preloadHash = runtime.preloadHash ?? null;
        preloadTrusted = runtime.preloadTrusted === true;
        overridesApplied = runtime.overridesApplied;
        overrideDetails = runtime.overrideDetails ?? [];
      }
      if (inv.maxWriteCalls != null || inv.maxReadCalls != null) {
        splitBudgets = true;
        maxWriteCalls = inv.maxWriteCalls ?? (LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_WRITE_CALLS ?? 400);
        maxReadCalls = inv.maxReadCalls ?? (LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_READ_CALLS ?? 1600);
      }
    }
    if (overrideDetails.length > 0) {
      const onOverrideLoaded = typeof inv.onOverrideLoaded === 'function' ? inv.onOverrideLoaded : this.onOverrideLoaded;
      if (onOverrideLoaded) onOverrideLoaded(overrideDetails.map((d) => ({ ...d })));
    }

    const ledger=new DiagnosticLedger(this.stderrMaxChars), start=performance.now();
    const phases: Record<string, any> = { action_gaps_ms: [] };
    const controller=new AbortController();
    let api_calls=0, write_calls=0, read_calls=0, say_calls=0;
    let stdout='', returned: any=null, outOmitted=0, outLines=0, retOmitted=0;
    let effects: string = FX.CONFIRMED, inFlightWrite: any=null, terminal: any=null, draining=false, queue=Promise.resolve(), lastFinish: number | undefined;
    let nonConfirmedWrites=0, writeFenced=false;
    const confirmedTotals=Object.create(null);
    const recoveredBlocked=Object.create(null);
    const diagnosticReasons=Object.create(null);
    const pendingNotSent=new Map();
    let lastRemaining: any=undefined, firstBlocker: any=null;
    const recordDiagReason=(id: any, reason: any)=>{
      if (!id || !reason) return;
      const rk=`${id}:${reason}`;
      diagnosticReasons[rk]=(diagnosticReasons[rk]??0)+1;
    };
    const unconfirmedSeen=new Set(), unconfirmedCoords: any[]=[];
    const recordUnconfirmed=(item: any)=>{
      if (item===undefined || item===null) return;
      const items=Array.isArray(item)?item:[item];
      for (const entry of items) {
        const k=JSON.stringify(entry);
        if (!unconfirmedSeen.has(k)) {
          unconfirmedSeen.add(k);
          if (unconfirmedCoords.length<8) unconfirmedCoords.push(entry);
        }
      }
    };
    const recordConfirmedFields=(src: any)=>{
      addConfirmedTotals(confirmedTotals,src);
    };
    const recordRemaining=(rem: any)=>{
      if (rem===undefined || rem===null) return;
      if (Array.isArray(rem)) {
        lastRemaining=rem.length>6?{ count:rem.length, sample:rem.slice(0,3) }:[...rem];
      } else {
        lastRemaining=rem;
      }
    };
    const recordBlocker=(entry: any)=>{
      if (firstBlocker || !entry) return;
      firstBlocker=entry;
    };
    const flushPendingNotSent=(targetKey: any=null)=>{
      const flushList=(entries: any)=>{
        for (const item of entries) {
          nonConfirmedWrites++;
          recordBlocker(item.blocker);
          ledger.add(item.row,item.key);
        }
      };
      if (targetKey!==null) {
        const list=pendingNotSent.get(targetKey);
        if (!list) return;
        pendingNotSent.delete(targetKey);
        flushList(list);
        return;
      }
      for (const list of pendingNotSent.values()) flushList(list);
      pendingNotSent.clear();
    };
    const tasks=new Set(), failures=new Map();
    const quiesced=Promise.withResolvers<any>(), receiptReady=Promise.withResolvers<void>();
    let quiesceFrame: any=null, hostPendingAtDone=0, finalizing=false, canceledDuringFinalize=false;
    let softYielded=false, softYieldPromise: any=null;
    let child: any, wallTimer: any, idleTimer: ReturnType<typeof setTimeout> | undefined;
    let inFlightRpcs = 0;
    const emitTrace = (event: Record<string, unknown>) => {
      const primary = typeof inv.onTrace === 'function' ? inv.onTrace : this.onTrace;
      const engineTrace = this.engine instanceof ChildProcessEngine && typeof this.engine.onTrace === 'function'
        ? this.engine.onTrace
        : null;
      if (typeof primary === 'function') {
        try { primary(event); } catch { /* ignore trace sink errors */ }
      }
      if (engineTrace && engineTrace !== primary) {
        try { engineTrace(event); } catch { /* ignore trace sink errors */ }
      }
    };
    const clearIdleTimer = () => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
    };
    const armIdleTimer = () => {
      clearIdleTimer();
      if (effectiveIdleTimeoutMs === null || terminal || draining || inFlightRpcs > 0) return;
      idleTimer = setTimeout(() => {
        if (terminal || draining || inFlightRpcs > 0) return;
        emitTrace({
          cat: 'runner',
          event: 'runner.idle_timeout',
          level: 'warn',
          ok: false,
          reason: 'idle_timeout',
          ms: effectiveIdleTimeoutMs,
          detail: { pid: child?.pid ?? null, idleTimeoutMs: effectiveIdleTimeoutMs },
        });
        end(J.ERROR, new ContractError(E.TIMEOUT, `Runner IPC inactivity timeout (${effectiveIdleTimeoutMs}ms) reached.`));
      }, effectiveIdleTimeoutMs);
    };
    const finish=(state: any,error: any,logged=false)=>{
      if (terminal) return;
      flushPendingNotSent();
      terminal={state,...(error && {error:normalizeError(error)})};
      if (error && !logged) ledger.add({error:terminal.error});
      if (inFlightWrite) {
        const { id,args,op }=inFlightWrite;
        const unknown=!op.mutationRecord || hasUnresolvedMutation(op);
        const proof=op.mutationRecord?.summary();
        ledger.add({id,args,status:'interrupted',effects:unknown ? FX.UNKNOWN : FX.CONFIRMED,
          ...(proof?.observedPose && { pos:proof.observedPose }),
          ...(proof && Object.keys(proof.edits).length && { edits:proof.edits })});
        if (unknown) {
          account(FX.UNKNOWN);
          nonConfirmedWrites++;
          recordUnconfirmed(args.pos??args);
        }
        recordBlocker({id,status:'interrupted',code:terminal.error?.code??E.INTERRUPTED,
          ...(args.pos && {at:args.pos})});
        inFlightWrite=null;
      }
      controller.abort(error);
    };
    const isQuiescentWorker=(frame: any)=>Boolean(
      frame &&
      frame.ok===true &&
      frame.tainted!==true &&
      frame.pendingRpc===0 &&
      Number.isFinite(frame.rssBytes) &&
      frame.rssBytes<=this.maxWorkerRssBytes
    );
    const waitForQuiesce=async()=>{
      if (quiesceFrame) return quiesceFrame;
      let timer;
      try {
        return await Promise.race([
          quiesced.promise,
          child.exited.then(()=>null),
          new Promise(resolve=>{ timer=setTimeout(()=>resolve(null),this.quiesceTimeoutMs); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    const end=(state: string, error?: any, logged?: boolean)=>{
      if (finalizing) {
        if (state!==J.OK || error) {
          canceledDuringFinalize=true;
          emitTrace({
            cat: 'runner',
            event: 'runner.kill',
            level: 'warn',
            ok: false,
            reason: error?.code ?? state,
            detail: { pid: child?.pid ?? null, state, canceledDuringFinalize: true },
          });
          child.kill('__runner_traced__');
        }
        return;
      }
      if (terminal) return;
      clearTimeout(wallTimer);
      clearIdleTimer();
      const mayPool=state===J.OK && !error && !inFlightWrite && hostPendingAtDone===0 && typeof child.release==='function';
      if (!mayPool) {
        finish(state,error,logged);
        emitTrace({
          cat: 'runner',
          event: 'runner.kill',
          level: 'warn',
          ok: false,
          reason: error?.code ?? state,
          detail: { pid: child?.pid ?? null, state, hostPendingAtDone },
        });
        child.kill('__runner_traced__');
        return;
      }
      finalizing=true;
      finish(state,error,logged);
      const handoff=waitForQuiesce().then(frame=>{
        finalizing=false;
        if (canceledDuringFinalize) return;
        if (isQuiescentWorker(frame)) {
          child.release();
        } else {
          const rssExceeded = Boolean(frame && Number.isFinite(frame.rssBytes) && frame.rssBytes > this.maxWorkerRssBytes);
          if (rssExceeded) {
            emitTrace({
              cat: 'runner',
              event: 'runner.rss_evict',
              level: 'warn',
              ok: false,
              reason: 'rss_limit',
              detail: { pid: child?.pid ?? null, rssBytes: frame.rssBytes, maxWorkerRssBytes: this.maxWorkerRssBytes },
            });
          }
          const killReason = rssExceeded
            ? 'rss_evict'
            : (!frame ? 'quiesce_timeout' : frame.tainted ? 'tainted' : frame.pendingRpc > 0 ? 'pending_rpc' : 'unhealthy');
          emitTrace({
            cat: 'runner',
            event: 'runner.kill',
            level: 'warn',
            ok: false,
            reason: killReason,
            detail: {
              pid: child?.pid ?? null,
              rssBytes: frame?.rssBytes ?? null,
              pendingRpc: frame?.pendingRpc ?? null,
              tainted: frame?.tainted ?? null,
            },
          });
          child.kill('__runner_traced__');
        }
      }).finally(()=>{
        if (this.pendingHandoff===handoff) this.pendingHandoff=null;
      });
      this.pendingHandoff=handoff;
      receiptReady.resolve();
    };
    function account(certainty: any) {
      if (certainty===FX.UNKNOWN || (effects===FX.CONFIRMED && certainty===FX.PARTIAL)) effects=certainty;
    }
    const initialTactical = inv.getTactical?.(true) ?? null;
    let lastSentTactical: any = initialTactical;
    const sameTacticalSig = (a: any, b: any) => {
      if (a === b) return true;
      if (!a || !b) return false;
      return a.epoch === b.epoch && a.dimension === b.dimension && a.rev === b.rev;
    };
    const perform=async ({n,id,args,argsJson,oversize}: any)=>{
      if (terminal || draining) return;
      const write=kinds.get(id)==='write';
      const op={signal:controller.signal,...(inv.mutationRecord && { mutationRecord:inv.mutationRecord })};
      let started=false;
      let targetKey=null;
      let resolvedArgs: unknown = args;
      const reply=(fields: any)=>{
        if (draining || terminal) return;
        const nextTac = inv.getTactical?.();
        const tacNorm = nextTac ?? null;
        if (!sameTacticalSig(tacNorm, lastSentTactical)) {
          lastSentTactical = tacNorm;
          child.send({ type:'reply',n,...fields,tactical:nextTac });
        } else {
          child.send({ type:'reply',n,...fields });
        }
      };
      try {
        if (!kinds.has(id)) throw new ContractError(E.API_UNKNOWN,'Capability not allowed.');
        if (oversize) throw new ContractError(E.BAD_ARGUMENT,'RPC argument too large.');
        if (resolvedArgs === undefined && typeof argsJson === 'string') {
          try {
            resolvedArgs = JSON.parse(argsJson);
          } catch {
            throw new ContractError(E.BAD_ARGUMENT, 'Malformed RPC argument JSON.');
          }
        }
        const valid=validateCapabilityArgs(id,resolvedArgs??undefined);
        if (id==='mc.say' && say_calls>=LIMITS.SCRIPT_MAX_SAY_CALLS) {
          const blockedSay={ status:'blocked',sent:false,text:valid.text,effects:FX.CONFIRMED,reason:'say_limit' };
          reply({ value:blockedSay });
          return;
        }
        if (write && writeFenced) {
          throw new ContractError(E.UNCONFIRMED_EFFECT,'Earlier write is unconfirmed; inspect before retrying.',{
            details:{ dispatch:'notSent',wholeCallNotSent:true,effects:FX.CONFIRMED },
          });
        }
        if (write) { targetKey=notSentTargetKey(id,valid); inFlightWrite={id,args:compactArgs(valid),op}; started=true; }
        const now=performance.now();
        if (lastFinish!==undefined) phases.action_gaps_ms.push(now-lastFinish);
        let value=await dispatch(id,valid,op);
        if (terminal) return;
        if (started && hasUnresolvedMutation(op,value)) {
          writeFenced=true;
          if (value?.effects!==FX.UNKNOWN) value={...value,effects:FX.UNKNOWN};
        }
        if (softYielded && value?.dispatch==='notSent' && value?.reason==='yielded_to_owner') {
          return;
        }
        if (id==='mc.say' && value?.sent!==false && value?.status!=='blocked') say_calls++;
        if (write) {
          const row=summary(id,inFlightWrite.args,value);
          account(row.effects);
          recordConfirmedFields(row);
          if (row.remaining!==undefined) recordRemaining(row.remaining);
          if (row.unconfirmed!==undefined) recordUnconfirmed(row.unconfirmed);
          const isRecoverableMoveDiag=id==='mc.move' && !row.error && row.effects!==FX.UNKNOWN &&
            row.unconfirmed===undefined && (row.status==='blocked' || row.effects===FX.PARTIAL || row.reached===false);
          const isWholeNotSentBlock=row.status==='blocked' && row.effects===FX.CONFIRMED &&
            (value?.dispatch==='notSent' || value?.wholeCallNotSent===true) &&
            row.unconfirmed===undefined && row.partial!==true;
          if (!isHardLedgerDiagnostic(row) && (isRecoverableMoveDiag || isWholeNotSentBlock) && targetKey !== null) {
            const reason=row.reason ?? (row.effects===FX.PARTIAL ? 'partial_move' : 'blocked');
            recordDiagReason(id,reason);
            const blocker={
              id,
              status:row.status,
              ...(row.reason && {reason:row.reason}),
              ...(row.retryOn && {retryOn:row.retryOn}),
              ...(row.at!==undefined && {at:row.at}),
              ...(row.blocker!==undefined && {blocker:row.blocker}),
            };
            const list=pendingNotSent.get(targetKey) ?? [];
            list.push({ row, key:okKey(valid,row), reason, blocker });
            pendingNotSent.set(targetKey,list);
          } else if (!hasLedgerDiagnostic(row) && row.effects===FX.CONFIRMED) {
            const resolved=id!=='mc.move' || row.reached===true;
            const buffered=targetKey !== null && resolved ? pendingNotSent.get(targetKey) : null;
            if (buffered?.length) {
              pendingNotSent.delete(targetKey);
              const reasonCounts=Object.create(null);
              let previousEffects=FX.CONFIRMED;
              for (const entry of buffered) {
                const r=entry.reason;
                reasonCounts[r]=(reasonCounts[r]??0)+1;
                const rk=`${id}:${r}`;
                recoveredBlocked[rk]=(recoveredBlocked[rk]??0)+1;
                previousEffects=worseEffects(previousEffects,entry.row.effects);
              }
              ledger.add(
                { id, status:'recovered', recovered_blocked:reasonCounts, effects:previousEffects },
                JSON.stringify(['recovered',id]),
                { isClean:true }
              );
            }
            ledger.add(row,okKey(valid,row),{ isClean:true });
          } else {
            if (targetKey !== null) flushPendingNotSent(targetKey);
            if (row.reason) recordDiagReason(id,row.reason);
            nonConfirmedWrites++;
            if (row.status==='blocked' || row.status==='partial' || row.status==='unconfirmed' ||
                row.reached===false || row.confirmed===false || (row.effects && row.effects!==FX.CONFIRMED)) {
              recordBlocker({
                id,
                ...(row.status && {status:row.status}),
                ...(row.reason && {reason:row.reason}),
                ...(row.retryOn && {retryOn:row.retryOn}),
                ...(row.at!==undefined && {at:row.at}),
                ...(row.blocker!==undefined && {blocker:row.blocker}),
              });
            }
            ledger.add(row,okKey(valid,row));
          }
        } else if (['blocked','partial','unconfirmed','interrupted'].includes(value?.status) || value?.effects===FX.UNKNOWN) {
          const row=summary(id,compactArgs(valid),value);
          recordDiagReason(id,row.reason ?? row.status);
          ledger.add(row);
        }
        reply({ value });
      } catch (err: any) {
        if (terminal) return;
        const error=normalizeError(err), detail=err?.details??error.details??{};
        if (
          softYielded &&
          detail.reason==='yielded_to_owner' &&
          (detail.dispatch==='notSent' || detail.wholeCallNotSent===true)
        ) {
          return;
        }
        const unresolved=started && hasUnresolvedMutation(op,detail);
        writeFenced ||= unresolved || (started && error.code===E.UNCONFIRMED_EFFECT);
        const certainty=unresolved ? FX.UNKNOWN : failureEffects(started,error,detail);
        failures.set(n,error); account(certainty);
        const pos=posOf(resolvedArgs), at=detail.at??detail.pos??pos;
        const row=summary(id,{},detail);
        row.error={code:error.code,message:error.message};
        Object.assign(row,{hint:error.hint,effects:certainty,firstPos:pos,lastPos:pos});
        if (certainty===FX.UNKNOWN) {
          row.unconfirmed=detail.unconfirmed??at;
        } else {
          delete row.unconfirmed;
          row.status??=certainty===FX.PARTIAL?'partial':'blocked';
          row.reason??=error.code;
          row.at=at;
        }
        if (write) {
          if (targetKey!==null) flushPendingNotSent(targetKey);
          recordDiagReason(id,row.reason ?? error.code);
          recordConfirmedFields(row);
          if (row.remaining!==undefined) recordRemaining(row.remaining);
          if (row.unconfirmed!==undefined) recordUnconfirmed(row.unconfirmed);
          recordBlocker({
            id,
            code:error.code,
            ...(row.status && {status:row.status}),
            ...(row.reason && {reason:row.reason}),
            ...(row.retryOn && {retryOn:row.retryOn}),
            ...(at!==undefined && {at}),
            ...(row.blocker!==undefined && {blocker:row.blocker}),
          });
        }
        ledger.add(row,JSON.stringify(['err',id,error.code,certainty,row.status,row.reason,row.retryOn,row.missing,row.blocker]));
        reply({ error });
      } finally { lastFinish=performance.now(); if (started) inFlightWrite=null; }
    };
    const receive=(frame: any)=>{
      if (frame?.type==='quiesced') {
        quiesceFrame=frame;
        quiesced.resolve(frame);
        return;
      }
      if (terminal || draining) return;
      if (frame?.type==='ready' || frame?.type==='heartbeat' || frame?.type==='progress') {
        armIdleTimer(); return;
      }
      if (frame.type==='stdout') {
        armIdleTimer();
        stdout+=frame.text.slice(0,LIMITS.STDOUT_MAX_CHARS-stdout.length); return;
      }
      if (frame.type==='call') {
        phases.first_rpc_ms??=performance.now()-start;
        const capKind=kinds.get(frame.id);
        if (splitBudgets) {
          if (capKind==='write') {
            if (Number.isSafeInteger(maxWriteCalls) && write_calls>=maxWriteCalls) {
              end(J.ERROR,new ContractError(E.LIMIT_EXCEEDED,`${maxWriteCalls}-write-call playbook budget exhausted.`)); return;
            }
            write_calls++;
          } else {
            if (Number.isSafeInteger(maxReadCalls) && read_calls>=maxReadCalls) {
              end(J.ERROR,new ContractError(E.LIMIT_EXCEEDED,`${maxReadCalls}-read-call playbook budget exhausted.`)); return;
            }
            read_calls++;
          }
          api_calls++;
        } else {
          if (api_calls>=LIMITS.RUN_SCRIPT_MAX_API_CALLS) {
            end(J.ERROR,new ContractError(E.LIMIT_EXCEEDED,`${LIMITS.RUN_SCRIPT_MAX_API_CALLS}-call script budget exhausted.`)); return;
          }
          api_calls++;
          if (capKind==='write') write_calls++;
          else read_calls++;
        }
        inFlightRpcs++;
        clearIdleTimer();
        const task=capKind==='write' ? (queue=queue.then(()=>perform(frame))) : perform(frame);
        tasks.add(task);
        task.finally(()=>{
          tasks.delete(task);
          inFlightRpcs=Math.max(0,inFlightRpcs-1);
          if (inFlightRpcs===0) armIdleTimer();
        });
        return;
      }
      if (frame.type==='done') {
        draining=true;
        clearIdleTimer();
        hostPendingAtDone=tasks.size;
        outOmitted=Math.max(0,(frame.logChars??stdout.length)-stdout.length); outLines=frame.omittedLines??0;
        retOmitted=Math.max(0,frame.length-frame.text.length);
        let error: any;
        try {
          if (!frame.ok) {
            const stack = typeof frame.stack === 'string' && frame.stack.length > 0 ? frame.stack : undefined;
            const known = failures.get(frame.failedCall);
            if (known) {
              if (stack && known instanceof ContractError) {
                known.details = { ...(known.details && typeof known.details === 'object' ? known.details : {}), stack };
              }
              throw known;
            }
            throw new ContractError(E.BAD_ARGUMENT, frame.text, stack ? { details: { stack } } : undefined);
          }
          returned=frame.abbreviated&&!frame.isJson ? frame.text : JSON.parse(frame.text);
        } catch (err) { error=err; }
        Promise.allSettled([...tasks]).then(()=>end(error?J.ERROR:J.OK,error,failures.has(frame.failedCall)));
      }
    };
    const runnerTrace = typeof inv.onTrace === 'function' ? inv.onTrace : this.onTrace;
    if (this.engine instanceof ChildProcessEngine) {
      child = this.engine.start(receive, runnerTrace ? { onTrace: runnerTrace } : undefined);
    } else {
      child = this.engine.start(receive);
      if (runnerTrace && (child.prewarmOutcome === 'cold' || child.prewarmOutcome === 'fallback')) {
        try {
          runnerTrace({
            cat: 'runner',
            event: 'runner.cold_fork',
            level: 'info',
            ok: true,
            reason: child.prewarmOutcome,
            detail: { pid: child.pid ?? null, prewarmOutcome: child.prewarmOutcome },
          });
        } catch { /* ignore trace sink errors */ }
      }
    }
    if (!terminal) {
      if (effectiveWallMs<=0) {
        end(J.ERROR,new ContractError(E.TIMEOUT,'Runner wall-clock limit reached.'));
      } else {
        wallTimer=setTimeout(()=>end(J.ERROR,new ContractError(E.TIMEOUT,'Runner wall-clock limit reached.')),effectiveWallMs);
      }
    }
    const done=Promise.race([receiptReady.promise,child.exited]).then(exit=>{
      clearTimeout(wallTimer);
      clearIdleTimer();
      if (!terminal) finish(J.ERROR,new ContractError(E.INTERRUPTED,exit.error??'Runner exited unexpectedly.'));
      phases.fork_to_ready_ms=child.forkToReadyMs;
      phases.worker_reused=child.workerReused;
      phases.prewarm_outcome=child.prewarmOutcome;
      phases.write_calls=write_calls;
      phases.read_calls=read_calls;
      if (overridesApplied.length) phases.overrides_applied=overridesApplied;
      if (overrideDetails.length) phases.override_details=overrideDetails;
      const truncated={stdout_chars:outOmitted,stdout_lines:outLines,stderr_chars:ledger.chars,stderr_records:ledger.omitted,returned_chars:retOmitted};
      const hasTruncation=outOmitted>0 || outLines>0 || ledger.chars>0 || ledger.omitted>0 || retOmitted>0;
      const recoverablePartialOnly=effects===FX.PARTIAL && Object.keys(recoveredBlocked).length>0;
      if (terminal.state===J.OK && recoverablePartialOnly && failures.size===0 && nonConfirmedWrites===0 && unconfirmedCoords.length===0 && !writeFenced) {
        effects=FX.CONFIRMED;
      }
      const compactEligible=terminal.state===J.OK && (effects===FX.CONFIRMED || recoverablePartialOnly) &&
        failures.size===0 && nonConfirmedWrites===0 && !hasTruncation;
      const progressSummary={
        ...(Object.keys(confirmedTotals).length && { confirmed:{ ...confirmedTotals } }),
        ...(Object.keys(recoveredBlocked).length && { recovered_blocked:{ ...recoveredBlocked } }),
        ...(Object.keys(diagnosticReasons).length && { diagnostic_reasons:{ ...diagnosticReasons } }),
        ...(lastRemaining!==undefined && { remaining:lastRemaining }),
        ...(firstBlocker && { first_blocker:firstBlocker }),
        ...(unconfirmedCoords.length && { unconfirmed:[...unconfirmedCoords], unconfirmed_count:unconfirmedSeen.size }),
      };
      const result={...terminal,elapsed_ms:Math.round(performance.now()-start),api_calls,effects,stdout,stderr:ledger.render(),returned,truncated};
      return Object.defineProperties(result,{
        phases:{value:phases},
        compactEligible:{value:compactEligible},
        progress:{value:Object.keys(progressSummary).length?progressSummary:null},
        stderrRows:{value:ledger.records()},
        overrideDetails:{value:overrideDetails},
      });
    });
    const startFrame={
      type:'start',
      code,
      ids:[...kinds.keys()],
      maxCalls:LIMITS.RUN_SCRIPT_MAX_API_CALLS,
      stdoutLimit:LIMITS.STDOUT_MAX_CHARS,
      returnedLimit:effectiveReturnedMaxChars,
      wallMs:effectiveWallMs,
      tactical:initialTactical,
      ...(preloadCode ? { preloadCode, ...(preloadHash ? { preloadHash } : {}), ...(preloadTrusted ? { preloadTrusted:true } : {}) } : {}),
      ...(splitBudgets ? { writeIds:WRITE_CAPABILITY_IDS, maxWriteCalls, maxReadCalls } : {}),
    };
    if (!terminal && !(this.engine instanceof ChildProcessEngine)) {
      try {
        if (typeof startFrame.preloadCode === 'string' && startFrame.preloadCode.length > 0 && startFrame.preloadTrusted !== true) {
          assertNoModuleImports(startFrame.preloadCode, { isAsyncRoot: false });
        }
        assertNoModuleImports(startFrame.code, { isAsyncRoot: true });
      } catch (err: any) {
        end(J.ERROR, new ContractError(E.BAD_ARGUMENT, String(err?.message ?? err)));
      }
    }
    if (!terminal) {
      child.send(startFrame);
      armIdleTimer();
    }
    const softYield=()=>{
      if (softYieldPromise) return softYieldPromise;
      if (terminal) return done;
      softYielded=true;
      draining=true;
      clearIdleTimer();
      softYieldPromise=Promise.allSettled([...tasks]).then(()=>{
        if (!terminal) end(J.STOPPED,null,true);
        return done;
      });
      return softYieldPromise;
    };
    return {pid:child.pid,done,softYield,stop:()=>{end(J.STOPPED,new ContractError(E.INTERRUPTED,'Runner stopped.')); return done;}};
  }
}
