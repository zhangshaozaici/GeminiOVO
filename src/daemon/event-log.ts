import { ATTENTION_EVENT_TYPES, LIMITS, CONNECTION_STATES as C, ERROR_CODES as E, ContractError } from '../contracts/index.js';
import type { DaemonEventRecord, UnknownRecord } from './types.js';

const attentionTypes = new Set<string>(ATTENTION_EVENT_TYPES);
const URGENT_WORLD_MOMENT_KINDS = new Set([
  'boss_sighting',
  'respawn_after_death',
  'low_hp_clutch',
  'dimension_enter',
]);
export function isWorldMomentExpired(event: DaemonEventRecord | UnknownRecord, now = Date.now()): boolean {
  return event.type === 'world_moment' && typeof event.expires_at === 'number' && now >= event.expires_at;
}
export function isUrgentWorldMoment(event: DaemonEventRecord | UnknownRecord): boolean {
  if (event.type !== 'world_moment') return false;
  if (typeof event.kind === 'string' && URGENT_WORLD_MOMENT_KINDS.has(event.kind)) return true;
  return typeof event.significance === 'number' && Number.isFinite(event.significance) && event.significance >= 7;
}
function isAttentionChatEvent(event: DaemonEventRecord): boolean {
  return (event.type === 'query' && event.local_answered !== true) || (event.type === 'chat' && event.attention === true);
}
export function isAttentionEvent(event: DaemonEventRecord | UnknownRecord, now = Date.now()): boolean {
  if (event.type==='query') return !event.local_answered && !event.local_answer_pending;
  if (event.type==='chat') return event.attention === true;
  if (event.type==='world_moment') return !isWorldMomentExpired(event, now);
  if (event.type==='job_finished') {
    if (event.plan_id) return false;
    const queueRemaining = typeof event.queue_remaining === 'number' ? event.queue_remaining : 0;
    if (
      queueRemaining > 0 &&
      event.queue_paused !== true &&
      event.state === 'ok' &&
      event.effects !== 'unknown' &&
      event.escalated !== true
    ) {
      return false;
    }
    return true;
  }
  if (event.type==='connection') return event.state===C.OFFLINE;
  return typeof event.type === 'string' && attentionTypes.has(event.type);
}

export interface EventLogRow {
  event: DaemonEventRecord;
  noise: boolean;
  key: string | undefined;
  attentionOnly: boolean;
  ephemeral: boolean;
  supersedeKey: string | undefined;
}

export interface EventLogPage {
  events: DaemonEventRecord[];
  next_cursor: number;
  gap: boolean;
  dropped: number;
}

export interface EventLogWaiterEntry {
  cancel: () => void;
  matches: (row: EventLogRow, evictedSeq?: number | null, evictedOnly?: boolean, evictedAttention?: boolean) => boolean;
}

export class EventLog {
  capacity: number;
  foldMs: number;
  clock: () => number;
  seq: number;
  evictedRanges: Array<[number, number]>;
  attentionEvictedRanges: Array<[number, number]>;
  rows: EventLogRow[];
  waiters: Map<() => void, EventLogWaiterEntry>;
  dropped: number;
  appended: number;
  folded: number;
  queryListeners: Set<() => void>;
  _maxAttentionCursor: number;

  constructor({ capacity = LIMITS.EVENT_LOG_CAPACITY, foldMs = 1500, clock = Date.now }: { capacity?: number; foldMs?: number; clock?: () => number } = {}) {
    this.capacity=capacity; this.foldMs=foldMs; this.clock=clock; this.seq=0;
    this.evictedRanges=[]; this.attentionEvictedRanges=[]; this.rows=[]; this.waiters=new Map(); this.dropped=0; this.appended=0; this.folded=0;
    this.queryListeners=new Set();
    this._maxAttentionCursor=0;
  }
  append(
    type: string,
    data: UnknownRecord = {},
    {
      noise = false,
      foldKey,
      attentionOnly = false,
      ephemeral = false,
      supersedeKey,
      ttlMs,
    }: { noise?: boolean; foldKey?: string; attentionOnly?: boolean; ephemeral?: boolean; supersedeKey?: string; ttlMs?: number } = {},
  ): DaemonEventRecord {
    if (['query','death','job_finished'].includes(type)) foldKey=undefined;
    const at=this.clock();
    this.appended++;
    if (supersedeKey !== undefined) {
      for (let idx = this.rows.length - 1; idx >= 0; idx--) {
        if (this.rows[idx].supersedeKey === supersedeKey) {
          this.rows.splice(idx, 1);
        }
      }
    }
    // Re-append a folded summary with a fresh cursor. A reader already past its old
    // position sees the update; important intervening messages stay in order.
    const i=foldKey === undefined ? -1 : this.rows.findIndex(r => r.key===foldKey && at-r.event.at<=this.foldMs);
    const old=i<0 ? null : this.rows.splice(i,1)[0].event;
    if (old) this.folded++;
    const count=(old?.count ?? 0)+1, seq=++this.seq;
    const clonedData = data && Object.keys(data).length > 0 ? structuredClone(data) : {};
    const label = typeof data.text === 'string' ? data.text : type;
    const event: DaemonEventRecord = { ...clonedData,type,at,seq,event_id:'e'+seq, ...(foldKey !== undefined && { count,
      summary:count===1 ? label : label+' (x'+count+')' }) };
    if (typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0) {
      event.expires_at = at + ttlMs;
    }
    if (type==='job_finished') event.final_event_seq=seq;
    Object.freeze(event);
    const newRow: EventLogRow = { event, noise, key: foldKey, attentionOnly, ephemeral, supersedeKey };
    this.rows.push(newRow);
    let evictedSeq: number | null = null;
    let evictedOnly = false;
    let evictedAttention = false;
    if (this.rows.length>this.capacity) {
      const limit = this.rows.length - 1;
      const findBefore = (pred: (r: EventLogRow) => boolean) => {
        for (let i = 0; i < limit; i++) if (pred(this.rows[i])) return i;
        return -1;
      };
      let evictIdx = findBefore((r) => r.ephemeral && isWorldMomentExpired(r.event, at));
      if (evictIdx < 0) evictIdx = findBefore((r) => r.noise || r.ephemeral);
      if (evictIdx < 0) evictIdx = findBefore((r) => !isAttentionChatEvent(r.event) && r.event.seq <= this._maxAttentionCursor);
      if (evictIdx < 0) evictIdx = findBefore((r) => isAttentionChatEvent(r.event) && r.event.seq <= this._maxAttentionCursor);
      if (evictIdx < 0) evictIdx = findBefore((r) => !isAttentionChatEvent(r.event));
      if (evictIdx < 0) evictIdx = 0;
      const [{event:lost,attentionOnly:only,ephemeral:lostEphemeral}]=this.rows.splice(evictIdx,1);
      if (!lostEphemeral) {
        evictedSeq = lost.seq;
        evictedOnly = only;
        if (!only) this.recordEviction(lost.seq);
        this.dropped++;
        if (isAttentionEvent(lost, at)) {
          evictedAttention = true;
          this.recordEviction(lost.seq,this.attentionEvictedRanges);
        }
      }
    }
    for (const [wake, entry] of [...this.waiters.entries()]) {
      if (entry.matches(newRow, evictedSeq, evictedOnly, evictedAttention)) wake();
    }
    if (type==='query' || (type==='chat' && data.attention===true)) for (const wake of this.queryListeners) wake();
    return event;
  }
  onQuery(wake: () => void): () => boolean {
    this.queryListeners.add(wake);
    return ()=>this.queryListeners.delete(wake);
  }
  markQueryLocalAcked(seq: number, safeText?: string | null, { answered = false }: { answered?: boolean } = {}): boolean {
    const row=this.rows.find(r=>r.event.type==='query' && r.event.seq===seq);
    if (!row) return false;
    const updated: DaemonEventRecord = { ...row.event, local_acked: true, local_answered: Boolean(answered) };
    delete updated.local_answer_pending;
    if (safeText) updated.local_ack_text=safeText;
    row.event=Object.freeze(updated);
    return true;
  }
  clearQueryLocalAcked(seq: number): boolean {
    const idx=this.rows.findIndex(r=>r.event.type==='query' && r.event.seq===seq);
    if (idx<0) return false;
    const row=this.rows[idx];
    if (!row.event.local_answer_pending && !row.event.local_acked && !row.event.local_answered) return false;
    const updated: DaemonEventRecord = { ...row.event, local_acked: false, local_answered: false };
    delete updated.local_answer_pending;
    delete updated.local_ack_text;
    if (seq<=this._maxAttentionCursor) {
      this.rows.splice(idx,1);
      const nextSeq=++this.seq;
      updated.seq=nextSeq;
      updated.event_id='e'+nextSeq;
      row.event=Object.freeze(updated);
      this.rows.push(row);
    } else {
      row.event=Object.freeze(updated);
    }
    for (const [wake, entry] of [...this.waiters.entries()]) {
      if (entry.matches(row, null, false, false)) wake();
    }
    for (const wake of this.queryListeners) wake();
    return true;
  }
  clearPendingLocalAnswers(): number {
    const pendingSeqs=this.rows
      .filter(r=>r.event.type==='query' && r.event.local_answer_pending===true)
      .map(r=>r.event.seq);
    for (const seq of pendingSeqs) {
      this.clearQueryLocalAcked(seq);
    }
    return pendingSeqs.length;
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
  read(after = 0, limit = 50, { attentionFilter, peek = false }: { attentionFilter?: (event: DaemonEventRecord) => boolean; peek?: boolean } = {}): EventLogPage {
    const now = this.clock();
    const rows=this.rows.filter(r => !isWorldMomentExpired(r.event, now) && (attentionFilter ? attentionFilter(r.event) : !r.attentionOnly));
    const earliestPendingSeq=attentionFilter
      ? this.rows.reduce<number | undefined>((min,r)=>{
          if (r.event.local_answer_pending!==true) return min;
          if (after<=this.seq && r.event.seq<=after) return min;
          return min===undefined || r.event.seq<min ? r.event.seq : min;
        },undefined)
      : undefined;
    if (after>this.seq) {
      const events=rows.slice(0,limit).map(r=>structuredClone(r.event));
      let next_cursor=rows.length>limit && events.length>0 ? events.at(-1)!.seq : this.seq;
      const lastReturnedSeq=events.length>0 ? events.at(-1)!.seq : 0;
      if (earliestPendingSeq!==undefined && lastReturnedSeq<earliestPendingSeq) {
        next_cursor=Math.max(0,Math.min(next_cursor,earliestPendingSeq-1));
      }
      if (!peek && attentionFilter && next_cursor>this._maxAttentionCursor) this._maxAttentionCursor=next_cursor;
      return { events,next_cursor,gap:true,dropped:this.dropped };
    }
    const available=rows.filter(r=>r.event.seq>after);
    const events=available.slice(0,limit).map(r=>structuredClone(r.event));
    // Include internal holes caused by priority eviction, not just a missing prefix.
    let cursor=available.length>limit && events.length>0 ? events.at(-1)!.seq : Math.max(after,this.seq);
    const lastReturnedSeq=events.length>0 ? events.at(-1)!.seq : 0;
    if (earliestPendingSeq!==undefined && lastReturnedSeq<earliestPendingSeq) {
      cursor=Math.max(after,Math.min(cursor,earliestPendingSeq-1));
    }
    if (!peek && attentionFilter && cursor>this._maxAttentionCursor) this._maxAttentionCursor=cursor;
    const ranges=attentionFilter ? this.attentionEvictedRanges : this.evictedRanges;
    const gap=ranges.some(([lo,hi])=>hi>after && lo<=cursor);
    return { events,next_cursor:cursor,gap,dropped:this.dropped };
  }
  waitForEvents({ after = 0, waitS = LIMITS.GET_EVENTS_DEFAULT_WAIT_S, limit = 50, signal, wakeFilter, includeFilter, attention = false }: { after?: number; waitS?: number; limit?: number; signal?: AbortSignal; wakeFilter?: (event: DaemonEventRecord) => boolean; includeFilter?: (event: DaemonEventRecord) => boolean; attention?: boolean } = {}): Promise<EventLogPage> {
    if (signal?.aborted) return Promise.reject(new ContractError(E.INTERRUPTED,'Event wait canceled.'));
    const readFilter = attention ? (includeFilter ?? wakeFilter) : undefined;
    const hasWake=(result: EventLogPage)=>{
      if (result.gap) return true;
      if (!wakeFilter) return result.events.length>0;
      if (result.events.some(wakeFilter)) return true;
      if (!attention) {
        return this.rows.some(r=>!r.attentionOnly && r.event.seq>after && wakeFilter(r.event));
      }
      if (result.events.length>=limit) {
        return this.rows.some(r=>r.event.seq>after && wakeFilter(r.event));
      }
      return false;
    };
    const read=(peek = false)=>this.read(after,limit,{attentionFilter:readFilter,peek});
    const commitCursor=(result: EventLogPage)=>{
      if (attention && result.next_cursor>this._maxAttentionCursor) this._maxAttentionCursor=result.next_cursor;
      return result;
    };
    const page=read(Boolean(waitS));
    if (!waitS || hasWake(page)) return Promise.resolve(commitCursor(page));
    return new Promise((resolve,reject)=>{
      const clean=()=>{ clearTimeout(timer); this.waiters.delete(wake); signal?.removeEventListener('abort',abort); };
      const wake=()=>{ const result=read(true); if(hasWake(result)) finish(result); };
      const finish=(result: EventLogPage)=>{ clean(); resolve(commitCursor(result)); };
      const abort=()=>{ clean(); reject(new ContractError(E.INTERRUPTED,'Event wait canceled.')); };
      const matches=(row: EventLogRow, evictedSeq: number | null = null, evictedOnly = false, evictedAttention = false)=>{
        if (evictedSeq !== null && evictedSeq > after) {
          if (attention ? evictedAttention : !evictedOnly) return true;
        }
        if (row.event.seq <= after) return false;
        if (attention) return wakeFilter ? wakeFilter(row.event) : true;
        return !row.attentionOnly && (!wakeFilter || wakeFilter(row.event));
      };
      const timer=setTimeout(()=>finish(read(false)),waitS*1000);
      this.waiters.set(wake,{ cancel: abort, matches }); signal?.addEventListener('abort',abort,{ once:true });
    });
  }
  stats() { return { appended:this.appended,folded:this.folded,dropped:this.dropped,retained:this.rows.length }; }
  close() { for (const entry of this.waiters.values()) entry.cancel(); this.queryListeners.clear(); }
}
