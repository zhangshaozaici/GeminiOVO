import { LIMITS, CONNECTION_STATES as C, ERROR_CODES as E, ContractError } from '../contracts/index.js';

const attentionTypes=new Set(['plan_finished','needs_attention','owner_hold','plan_cancelled','vital_emergency','vital_trapped','death','disconnected','stop','owner_halt']);
export function isAttentionEvent(event) {
  if (event.type==='query') return !event.local_answered && !event.local_answer_pending;
  if (event.type==='job_finished') return !event.plan_id;
  if (event.type==='connection') return event.state===C.OFFLINE;
  return attentionTypes.has(event.type);
}

export class EventLog {
  constructor({ capacity=LIMITS.EVENT_LOG_CAPACITY, foldMs=1500, clock=Date.now }={}) {
    this.capacity=capacity; this.foldMs=foldMs; this.clock=clock; this.seq=0;
    this.evictedRanges=[]; this.attentionEvictedRanges=[]; this.rows=[]; this.waiters=new Map(); this.dropped=0; this.appended=0; this.folded=0;
    this.queryListeners=new Set();
  }
  append(type, data={}, { noise=false, foldKey, attentionOnly=false }={}) {
    if (['query','death','job_finished'].includes(type)) foldKey=undefined;
    const at=this.clock();
    this.appended++;
    // Re-append a folded summary with a fresh cursor. A reader already past its old
    // position sees the update; important intervening messages stay in order.
    const i=foldKey === undefined ? -1 : this.rows.findIndex(r => r.key===foldKey && at-r.event.at<=this.foldMs);
    const old=i<0 ? null : this.rows.splice(i,1)[0].event;
    if (old) this.folded++;
    const count=(old?.count ?? 0)+1, seq=++this.seq;
    const event={ ...structuredClone(data),type,at,seq,event_id:'e'+seq, ...(foldKey !== undefined && { count,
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
  onQuery(wake) {
    this.queryListeners.add(wake);
    return ()=>this.queryListeners.delete(wake);
  }
  markQueryLocalAcked(seq, safeText, { answered = false } = {}) {
    const row=this.rows.find(r=>r.event.type==='query' && r.event.seq===seq);
    if (!row) return false;
    row.event.local_acked=true;
    row.event.local_answered=Boolean(answered);
    delete row.event.local_answer_pending;
    if (safeText) row.event.local_ack_text=safeText;
    return true;
  }
  clearQueryLocalAcked(seq) {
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
  isQueryLocalAcked(seq) {
    return Boolean(this.rows.find(r=>r.event.type==='query' && r.event.seq===seq)?.event?.local_acked);
  }
  recordEviction(seq,ranges=this.evictedRanges) {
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
  read(after=0,limit=50,{attentionFilter}={}) {
    const rows=this.rows.filter(r=>attentionFilter ? attentionFilter(r.event) : !r.attentionOnly);
    if (after>this.seq) {
      const events=rows.slice(0,limit).map(r=>structuredClone(r.event));
      const next_cursor=rows.length>limit && events.length>0 ? events.at(-1).seq : this.seq;
      return { events,next_cursor,gap:true,dropped:this.dropped };
    }
    const available=rows.filter(r=>r.event.seq>after);
    const events=available.slice(0,limit).map(r=>structuredClone(r.event));
    // Include internal holes caused by priority eviction, not just a missing prefix.
    const cursor=available.length>limit && events.length>0 ? events.at(-1).seq : Math.max(after,this.seq);
    const ranges=attentionFilter ? this.attentionEvictedRanges : this.evictedRanges;
    const gap=ranges.some(([lo,hi])=>hi>after && lo<=cursor);
    return { events,next_cursor:cursor,gap,dropped:this.dropped };
  }
  waitForEvents({ after=0,waitS=LIMITS.GET_EVENTS_DEFAULT_WAIT_S,limit=50,signal,wakeFilter,attention=false }={}) {
    if (signal?.aborted) return Promise.reject(new ContractError(E.INTERRUPTED,'Event wait canceled.'));
    const hasWake=(result)=>{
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
      const finish=result=>{ clean(); resolve(result); };
      const abort=()=>{ clean(); reject(new ContractError(E.INTERRUPTED,'Event wait canceled.')); };
      const timer=setTimeout(()=>finish(read()),waitS*1000);
      this.waiters.set(wake,abort); signal?.addEventListener('abort',abort,{ once:true });
    });
  }
  stats() { return { appended:this.appended,folded:this.folded,dropped:this.dropped,retained:this.rows.length }; }
  close() { for (const cancel of this.waiters.values()) cancel(); this.queryListeners.clear(); }
}
