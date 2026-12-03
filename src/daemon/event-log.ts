import { ATTENTION_EVENT_TYPES, LIMITS, CONNECTION_STATES as C, ERROR_CODES as E, ContractError } from '../contracts/index.js';

const attentionTypes = new Set<string>(ATTENTION_EVENT_TYPES);
export function isAttentionEvent(event: Record<string, any>): boolean {
  if (event.type==='query') return !event.local_answered && !event.local_answer_pending;
  if (event.type==='job_finished') return !event.plan_id;
  if (event.type==='connection') return event.state===C.OFFLINE;
  return attentionTypes.has(event.type);
}

export interface EventLogRow {
  event: Record<string, any>;
  noise: boolean;
  key: string | undefined;
  attentionOnly: boolean;
}

export interface EventLogPage {
  events: Record<string, any>[];
  next_cursor: number;
  gap: boolean;
  dropped: number;
}

export class EventLog {
  capacity: number;
  foldMs: number;
  clock: () => number;
  seq: number;
  evictedRanges: Array<[number, number]>;
  attentionEvictedRanges: Array<[number, number]>;
  rows: EventLogRow[];
  waiters: Map<() => void, () => void>;
  dropped: number;
  appended: number;
  folded: number;
  queryListeners: Set<() => void>;

  constructor({ capacity = LIMITS.EVENT_LOG_CAPACITY, foldMs = 1500, clock = Date.now }: { capacity?: number; foldMs?: number; clock?: () => number } = {}) {
    this.capacity=capacity; this.foldMs=foldMs; this.clock=clock; this.seq=0;
    this.evictedRanges=[]; this.attentionEvictedRanges=[]; this.rows=[]; this.waiters=new Map(); this.dropped=0; this.appended=0; this.folded=0;
    this.queryListeners=new Set();
  }
  append(type: string, data: Record<string, any> = {}, { noise = false, foldKey, attentionOnly = false }: { noise?: boolean; foldKey?: string; attentionOnly?: boolean } = {}): Record<string, any> {
    if (['query','death','job_finished'].includes(type)) foldKey=undefined;
    const at=this.clock();
    this.appended++;
    // Re-append a folded summary with a fresh cursor. A reader already past its old
    // position sees the update; important intervening messages stay in order.
    const i=foldKey === undefined ? -1 : this.rows.findIndex(r => r.key===foldKey && at-r.event.at<=this.foldMs);
    const old=i<0 ? null : this.rows.splice(i,1)[0].event;
    if (old) this.folded++;
    const count=(old?.count ?? 0)+1, seq=++this.seq;
    const event: Record<string, any> = { ...structuredClone(data),type,at,seq,event_id:'e'+seq, ...(foldKey !== undefined && { count,
      summary:count===1 ? (data.text??type) : (data.text??type)+' (x'+count+')' }) };
    if (type==='job_finished') event.final_event_seq=seq;
    this.rows.push({ event,noise,key:foldKey,attentionOnly });
    if (this.rows.length>this.capacity) {
      const n=this.rows.findIndex(r=>r.noise);
      const [{event:lost,attentionOnly:only}]=this.rows.splice(Math.max(n,0),1);
      if (!only) this.recordEviction(lost.seq);
      this.dropped++;
      if (isAttentionEvent(lost)) this.recordEviction(lost.seq,this.attentionEvictedRanges);
    }
    for (const wake of this.waiters.keys()) wake();
    if (type==='query') for (const wake of this.queryListeners) wake();
    return structuredClone(event);
  }
  onQuery(wake: () => void): () => boolean {
    this.queryListeners.add(wake);
    return ()=>this.queryListeners.delete(wake);
  }
  markQueryLocalAcked(seq: number, safeText?: string | null, { answered = false }: { answered?: boolean } = {}): boolean {
    const row=this.rows.find(r=>r.event.type==='query' && r.event.seq===seq);
    if (!row) return false;
    row.event.local_acked=true;
    row.event.local_answered=Boolean(answered);
    delete row.event.local_answer_pending;
    if (safeText) row.event.local_ack_text=safeText;
    return true;
  }
  clearQueryLocalAcked(seq: number): boolean {
    const row=this.rows.find(r=>r.event.type==='query' && r.event.seq===seq);
    if (!row) return false;
    row.event.local_acked=false;
    row.event.local_answered=false;
    delete row.event.local_answer_pending;
    delete row.event.local_ack_text;
    for (const wake of this.waiters.keys()) wake();
    for (const wake of this.queryListeners) wake();
    return true;
  }
  isQueryLocalAcked(seq: number): boolean {
    return Boolean(this.rows.find(r=>r.event.type==='query' && r.event.seq===seq)?.event?.local_acked);
  }
  recordEviction(seq: number, ranges: Array<[number, number]> = this.evictedRanges): void {
    let i=ranges.findIndex(([,hi])=>hi>=seq-1);
    if (i<0) i=ranges.length;
    let lo=seq, hi=seq;
    while (i<ranges.length && ranges[i][0]<=hi+1) {
      const [a,b]=ranges.splice(i,1)[0]; lo=Math.min(lo,a); hi=Math.max(hi,b);
    }
    ranges.splice(i,0,[lo,hi]);
    while (ranges.length>64) {
      const [,watermarkHi]=ranges[1];
      ranges.splice(0,2,[1,watermarkHi]);
    }
  }
  read(after = 0, limit = 50, { attentionFilter }: { attentionFilter?: (event: Record<string, any>) => boolean } = {}): EventLogPage {
    const rows=this.rows.filter(r=>attentionFilter ? attentionFilter(r.event) : !r.attentionOnly);
    if (after>this.seq) {
      const events=rows.slice(0,limit).map(r=>structuredClone(r.event));
      const next_cursor=rows.length>limit && events.length>0 ? events.at(-1)!.seq : this.seq;
      return { events,next_cursor,gap:true,dropped:this.dropped };
    }
    const available=rows.filter(r=>r.event.seq>after);
    const events=available.slice(0,limit).map(r=>structuredClone(r.event));
    // Include internal holes caused by priority eviction, not just a missing prefix.
    const cursor=available.length>limit && events.length>0 ? events.at(-1)!.seq : Math.max(after,this.seq);
    const ranges=attentionFilter ? this.attentionEvictedRanges : this.evictedRanges;
    const gap=ranges.some(([lo,hi])=>hi>after && lo<=cursor);
    return { events,next_cursor:cursor,gap,dropped:this.dropped };
  }
  waitForEvents({ after = 0, waitS = LIMITS.GET_EVENTS_DEFAULT_WAIT_S, limit = 50, signal, wakeFilter, attention = false }: { after?: number; waitS?: number; limit?: number; signal?: AbortSignal; wakeFilter?: (event: Record<string, any>) => boolean; attention?: boolean } = {}): Promise<EventLogPage> {
    if (signal?.aborted) return Promise.reject(new ContractError(E.INTERRUPTED,'Event wait canceled.'));
    const hasWake=(result: any)=>{
      if (result.gap) return true;
      if (attention || !wakeFilter) return result.events.length>0;
      if (result.events.some(wakeFilter)) return true;
      return this.rows.some(r=>!r.attentionOnly && r.event.seq>after && wakeFilter(r.event));
    };
    const read=()=>this.read(after,limit,{attentionFilter:attention ? wakeFilter : undefined});
    const page=read();
    if (!waitS || hasWake(page)) return Promise.resolve(page);
    return new Promise((resolve,reject)=>{
      const clean=()=>{ clearTimeout(timer); this.waiters.delete(wake); signal?.removeEventListener('abort',abort); };
      const wake=()=>{ const result=read(); if(hasWake(result)) finish(result); };
      const finish=(result: any)=>{ clean(); resolve(result); };
      const abort=()=>{ clean(); reject(new ContractError(E.INTERRUPTED,'Event wait canceled.')); };
      const timer=setTimeout(()=>finish(read()),waitS*1000);
      this.waiters.set(wake,abort); signal?.addEventListener('abort',abort,{ once:true });
    });
  }
  stats() { return { appended:this.appended,folded:this.folded,dropped:this.dropped,retained:this.rows.length }; }
  close() { for (const cancel of this.waiters.values()) cancel(); this.queryListeners.clear(); }
}
