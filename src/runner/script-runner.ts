import {
  LIMITS, SCRIPT_CAPABILITIES, WRITE_CAPABILITY_IDS, getCapability, validateCapabilityArgs, normalizeError,
  ERROR_CODES as E, ContractError, EFFECT_CERTAINTY as FX, JOB_STATES as J, classifyReceipt,
  type NormalizedError, type TacticalFrame, type Vec3Like,
} from '../contracts/index.js';
import {
  ChildProcessEngine,
  type EngineCallFrame,
  type EngineHandle,
  type EngineQuiescedFrame,
  type EngineWorkerToHostFrame,
  type JsEnginePort,
} from './engine-port.js';
import { assertNoModuleImports, loadPlaybookRuntime, validatePlaybookId, type PlaybookOverrideDetail } from './playbook-loader.js';
import {
  UnconfirmedEvidenceCollector,
  attachInternalUnconfirmedEvidence,
  hasUnconfirmedEvidence,
} from './unconfirmed-evidence.js';

export interface DiagnosticRowRecord {
  id?: string;
  status?: string;
  reason?: string;
  calls?: number;
  count?: number;
  effects?: string;
  recovered_blocked?: Record<string, number>;
  error?: { code?: string; message?: string };
  errors?: Record<string, number>;
  code?: string;
  omitted?: number;
  dispatch?: string;
  unconfirmed?: unknown;
  ticket_id?: string;
  tickets?: unknown[];
  hits?: number;
  reached?: boolean;
  obtained?: number;
  partial?: boolean;
  confirmed?: boolean;
  remaining?: unknown;
  missing?: unknown;
  at?: unknown;
  blocker?: unknown;
  retryOn?: unknown;
  hint?: unknown;
  firstPos?: unknown;
  lastPos?: unknown;
  pos?: unknown;
  action?: unknown;
  via?: unknown;
  [key: string]: unknown;
}

export type PlainDiagnosticLine = string & {
  readonly id?: undefined;
  readonly status?: undefined;
  readonly reason?: undefined;
  readonly calls?: undefined;
  readonly recovered_blocked?: undefined;
};

export type DiagnosticRow = PlainDiagnosticLine | DiagnosticRowRecord;

export interface MutationRecordLike {
  hasPendingMutation(): boolean;
  pendingMutations?(): Array<{ kind: string; cellKey?: string }>;
  summary(): { observedPose?: Vec3Like; edits: Record<string, unknown> };
}

export interface RunnerOpContext {
  signal: AbortSignal;
  mutationRecord?: MutationRecordLike;
  hasActiveWriteFence?: () => boolean;
}

export type ScriptDispatchFn = (
  id: string,
  args: Record<string, unknown>,
  op: RunnerOpContext,
) => unknown | Promise<unknown>;

export interface ScriptRunnerOptions {
  engine?: JsEnginePort;
  wallMs?: number;
  idleTimeoutMs?: number | null;
  stderrMaxChars?: number;
  returnedMaxChars?: number;
  quiesceTimeoutMs?: number;
  maxWorkerRssBytes?: number;
  overrideDir?: string | null;
  onOverrideLoaded?: ((details: PlaybookOverrideDetail[]) => void) | null;
  onTrace?: ((event: Record<string, unknown>) => void) | null;
}

export interface ScriptRunOptions {
  code?: string;
  playbook?: string | null;
  params?: Record<string, unknown>;
  includePlaybooks?: boolean | 'auto';
  overrideDir?: string | null;
  wallMs?: number | null;
  idleTimeoutMs?: number | null;
  returnedMaxChars?: number | null;
  maxWriteCalls?: number | null;
  maxReadCalls?: number | null;
  runtimeCtx?: Record<string, unknown>;
  mutationRecord?: MutationRecordLike;
  getTactical?: (initial?: boolean) => TacticalFrame | null | undefined;
  onOverrideLoaded?: ((details: PlaybookOverrideDetail[]) => void) | null;
  onTrace?: ((event: Record<string, unknown>) => void) | null;
  dispatch?: ScriptDispatchFn;
}

interface LedgerRow {
  record: Record<string, unknown>;
  value: DiagnosticRow | null;
  key: string | null | undefined;
  line: string;
  priority: number;
  isClean: boolean;
}

interface PendingNotSentEntry {
  row: Record<string, unknown>;
  key: string;
  reason: string;
  blocker: Record<string, unknown>;
}

interface InFlightWrite {
  id: string;
  args: Record<string, unknown>;
  op: RunnerOpContext;
}

interface TerminalState {
  state: string;
  error?: NormalizedError;
}

const kinds = new Map(SCRIPT_CAPABILITIES.map(c => [c.id,c.kind]));
const asRec = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const position=(p: unknown): Vec3Like | undefined => {
  const r = asRec(p);
  return r && typeof r.x === 'number' && typeof r.y === 'number' && typeof r.z === 'number' &&
    Number.isFinite(r.x) && Number.isFinite(r.y) && Number.isFinite(r.z)
    ? { x: r.x, y: r.y, z: r.z }
    : undefined;
};
const posOf=(a: unknown): Vec3Like | undefined => {
  const r = asRec(a);
  if (!r) return undefined;
  const aim = asRec(r.aim);
  const cells = Array.isArray(r.cells) ? r.cells : null;
  return position(r) ?? position(r.pos) ?? position(aim?.pos) ?? position(r.to) ?? position(r.near) ?? position(r.awayFrom) ?? position(r.at) ??
    position(r.origin) ?? position(r.target) ?? (cells?.length === 1 ? position(cells[0]) : undefined);
};
const cellKeyOf=(p: Vec3Like)=>`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
function notSentTargetKey(id: string, validArgs: unknown): string | null {
  const a = asRec(validArgs) ?? {};
  const aim = asRec(a.aim);
  const win = asRec(a.window);
  const dedupKey = getCapability(id)?.dedupKey ?? 'id';
  switch (dedupKey) {
    case 'move':
      if (a.entityId != null) return JSON.stringify([id, 'entity', a.entityId, a.range, a.leash]);
      if (a.awayFrom) return JSON.stringify([id, 'awayFrom', a.awayFrom, a.distance, a.leash]);
      return JSON.stringify([id, a.near ? 'near' : 'to', a.near ?? a.to, a.range, a.leash]);
    case 'entity_or_pos': {
      const entityId = a.entityId ?? aim?.entityId;
      if (entityId != null) return JSON.stringify([id, 'ent', entityId]);
      if (id === 'mc.attack' && a.target != null) return JSON.stringify([id, 'ent', a.target]);
      const p = posOf(a) ?? position(aim?.fluidSource) ?? position(aim?.point);
      if (p) return JSON.stringify([id, 'pos', cellKeyOf(p)]);
      return JSON.stringify([id]);
    }
    case 'pos': {
      const p = posOf(a) ?? position(aim?.fluidSource) ?? position(aim?.point);
      if (p) return JSON.stringify([id, 'pos', cellKeyOf(p)]);
      return JSON.stringify([id]);
    }
    case 'window': {
      const winId = a.windowId ?? win?.id ?? null;
      const winGen = a.generation ?? win?.generation ?? null;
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
    case 'item':
      return JSON.stringify([id, 'item', a.item ?? a.slot ?? a.from ?? a.action ?? '']);
    default:
      return JSON.stringify([id]);
  }
}
const CONFIRMED_FIELDS=['obtained','broken','crafted','placed','confirmedHits'];
const SUM_FIELDS=[...CONFIRMED_FIELDS,'hits'];
const NUMERIC_TOTALS=['confirmed'];
const STATE_FIELDS=['status','reason','retryOn','remaining','missing','at','blocker'];
const SPATIAL_ARG_KEYS=new Set(['pos','to','near','awayFrom','origin','target','cells','aim','entityId']);
const hasUnresolvedMutation=(op: RunnerOpContext, receipt?: unknown): boolean => {
  const r = asRec(receipt);
  const fencedCells = r && Array.isArray(r.fencedCells) ? r.fencedCells : null;
  return Boolean(
    op.mutationRecord?.hasPendingMutation() ||
    op.hasActiveWriteFence?.() || r?.hasPendingMutation || r?.cursorUnknown ||
    r?.pendingWrite || r?.fenced || fencedCells?.length || (r?.reason==='write_fence' && classifyReceipt(r).isUnknown) ||
    ((r?.dispatch==='sent' || r?.dispatch==='inDoubt') && classifyReceipt(r).isUnknown)
  );
};
const classifyWriteFenceScope=(
  id: string,
  args: Record<string, unknown>,
  op: RunnerOpContext,
  receipt?: unknown,
): { global: boolean; cells: string[] } => {
  if (!hasUnresolvedMutation(op, receipt)) return { global: false, cells: [] };
  const r = asRec(receipt);
  if (r?.cursorUnknown === true) return { global: true, cells: [] };
  const cells = new Set<string>();
  if (op.mutationRecord?.hasPendingMutation()) {
    const pending = op.mutationRecord.pendingMutations?.();
    if (!pending || pending.length === 0) return { global: true, cells: [] };
    for (const p of pending) {
      if (p.kind !== 'block' || typeof p.cellKey !== 'string' || p.cellKey.length === 0) {
        return { global: true, cells: [] };
      }
      cells.add(p.cellKey);
    }
  }
  const fencedCells = r && Array.isArray(r.fencedCells) ? r.fencedCells : null;
  if (fencedCells && fencedCells.length > 0) {
    for (const c of fencedCells) {
      const pt = position(c);
      if (pt) cells.add(cellKeyOf(pt));
      else if (typeof c === 'string' && c.length > 0) cells.add(c);
    }
  }
  const isBlockCap = id === 'mc.dig' || (id === 'mc.use' && args.via === 'block');
  if (cells.size === 0 && isBlockCap) {
    const pt = posOf(args) ?? position(r?.pos) ?? position(r?.at);
    if (pt) cells.add(cellKeyOf(pt));
  }
  if (cells.size > 0) return { global: false, cells: [...cells] };
  return { global: true, cells: [] };
};
const NON_POOLABLE_ERROR_CODES = new Set<string>([E.TIMEOUT, E.LIMIT_EXCEEDED, E.INTERRUPTED, E.BODY_DIRTY]);
const hasValue=(v: unknown)=>v!=null && (typeof v==='object'?Object.keys(v).length>0:Boolean(v));
const DIAGNOSTIC_FIELDS=['retryOn','remaining','missing','at','blocker'];
export function classifyDiagnosticRow(row: DiagnosticRow): 'hard' | 'soft' | 'diagnostic' | 'clean' {
  if (typeof row==='string') return 'hard';
  const tickets = Array.isArray(row.tickets) ? row.tickets : null;
  if (row.error || row.errors || row.code || row.omitted != null ||
      row.effects===FX.UNKNOWN || row.dispatch==='inDoubt' || row.status==='interrupted' ||
      row.status==='unconfirmed' || hasUnconfirmedEvidence(row) || row.ticket_id || tickets?.length) return 'hard';
  const isBenignAttackNoTarget =
    row.id === 'mc.attack' &&
    (row.status === undefined || row.status === 'ok') &&
    row.reason === 'no_target' &&
    (!row.hits || row.hits === 0);
  const isSuccessfulPickup = row.id === 'mc.move' && row.status === 'ok' &&
    row.reached === true && typeof row.obtained === 'number' && row.obtained > 0 && row.reason === 'collected';
  const statusStr = typeof row.status === 'string' ? row.status : '';
  const diagnostic=Boolean(!isBenignAttackNoTarget && !isSuccessfulPickup && hasValue(row.reason) ||
    row.effects && row.effects!==FX.CONFIRMED || row.reached===false || row.partial===true ||
    row.confirmed===false || row.recovered_blocked || ['blocked','partial','recovered'].includes(statusStr) ||
    DIAGNOSTIC_FIELDS.some(k=>hasValue(row[k])));
  if (!diagnostic) return 'clean';
  return typeof row.id === 'string' && kinds.has(row.id) && (row.reason || row.status) ? 'soft' : 'diagnostic';
}
export const hasLedgerDiagnostic=(row: DiagnosticRow)=>classifyDiagnosticRow(row)!=='clean';
export const isHardLedgerDiagnostic=(row: DiagnosticRow)=>classifyDiagnosticRow(row)==='hard';
export const isSoftLedgerDiagnostic=(row: DiagnosticRow)=>classifyDiagnosticRow(row)==='soft';
export function readDiagnosticRows(receipt: { stderrRows?: DiagnosticRow[]; stderr?: unknown }): DiagnosticRow[] {
  if (receipt.stderrRows) return receipt.stderrRows;
  if (typeof receipt.stderr!=='string') return [];
  return receipt.stderr.split('\n').map((line)=>line.trim()).filter(Boolean).map((line): DiagnosticRow => {
    try {
      const row: unknown = JSON.parse(line);
      if (row && typeof row==='object' && !Array.isArray(row)) return row as DiagnosticRowRecord;
    } catch { /* Older or custom runners can emit plain stderr. */ }
    return line as PlainDiagnosticLine;
  });
}
export const renderDiagnosticRows=(rows: readonly DiagnosticRow[])=>rows.map((row)=>typeof row==='string' ? row : JSON.stringify(row)).join('\n');
const worseEffects=(a: unknown, b: unknown): string => {
  if (a===FX.UNKNOWN || b===FX.UNKNOWN) return FX.UNKNOWN;
  if (a===FX.PARTIAL || b===FX.PARTIAL) return FX.PARTIAL;
  return typeof b === 'string' ? b : (typeof a === 'string' ? a : FX.CONFIRMED);
};
function compactArgs(a: Record<string, unknown> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of ['action','via','block','item','input','ore','material','species','target','ticket','for','count','player'])
    if (typeof a[k]==='string' || typeof a[k]==='number') out[k]=a[k];
  if (a.want) out.want=a.want;
  if (posOf(a)) out.pos=posOf(a);
  return out;
}
function summary(id: string, args: Record<string, unknown>, v: unknown): Record<string, unknown> {
  const rec = asRec(v);
  const diag = asRec(rec?.diagnosis);
  const out: Record<string, unknown> = { id, ...args };
  for (const k of ['obtained','broken','crafted','reached','equipped','hits','confirmedHits','killCredit','placed',
    'unconfirmed','unconfirmed_count','unconfirmed_min_count','partial','confirmedProgress','firstBlocker','ticket_id','tickets',...NUMERIC_TOTALS,...STATE_FIELDS])
    if (rec?.[k]!==undefined) out[k]=rec[k];
  if (diag?.blocker!=null) out.blocker??=diag.blocker;
  if (diag?.reason!=null) out.reason??=diag.reason;
  out.effects=classifyReceipt(rec).isUnknown ? FX.UNKNOWN : (rec?.effects??FX.CONFIRMED);
  return out;
}
function cleanKeyArgs(args: unknown): unknown {
  const rec = asRec(args);
  if (!rec) return args;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (!SPATIAL_ARG_KEYS.has(k)) out[k] = v;
  }
  return out;
}
function okKey(args: unknown, row: Record<string, unknown>): string {
  const isCleanOk=!row.error && row.effects===FX.CONFIRMED && !hasLedgerDiagnostic(row);
  const keyArgs=isCleanOk ? cleanKeyArgs(args) : args;
  return JSON.stringify([row.id,keyArgs,typeof row.confirmed,row.status,row.reason,row.retryOn,row.missing,
    typeof row.remaining==='object'?row.remaining:null,row.at,row.blocker,row.reached,row.partial,row.effects,row.unconfirmed,row.unconfirmed_count,row.unconfirmed_min_count]);
}
function failureEffects(writeStarted: boolean, error: NormalizedError, detail: Record<string, unknown>): string {
  if (!writeStarted) return FX.CONFIRMED;
  if (classifyReceipt(detail).isUnknown || error.code===E.UNCONFIRMED_EFFECT) return FX.UNKNOWN;
  if (detail.effects===FX.PARTIAL) return FX.PARTIAL;
  if (detail.wholeCallNotSent===true) return FX.CONFIRMED;
  // notSent fences one physical step, not the earlier steps of a compound write.
  return detail.dispatch!=='notSent' && detail.effects===FX.CONFIRMED ? FX.CONFIRMED : FX.PARTIAL;
}
function addConfirmedTotals(totals: Record<string, number>, src: Record<string, unknown>): void {
  for (const field of CONFIRMED_FIELDS) {
    const v=src[field], key=field==='confirmedHits' ? 'hits' : field;
    const n=typeof v === 'number' && Number.isFinite(v) ? v : v===true ? 1 : 0;
    if (n>0) totals[key]=(totals[key]??0)+n;
  }
  for (const key of NUMERIC_TOTALS) {
    const v = src[key];
    if (typeof v === 'number' && Number.isFinite(v) && v>0) totals[key]=(totals[key]??0)+v;
  }
}
function mergeUnconfirmed(a: unknown, b: unknown): unknown {
  if (a===undefined) return b;
  if (b===undefined) return a;
  const list=[...(Array.isArray(a)?a:[a]),...(Array.isArray(b)?b:[b])];
  const seen=new Set<string>(), unique: unknown[]=[];
  for (const item of list) {
    const k=JSON.stringify(item);
    if (!seen.has(k)) { seen.add(k); unique.push(item); }
  }
  return unique.length===1 ? unique[0] : unique;
}
function mergeRecords(tail: Record<string, unknown>, next: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...tail, ...next, effects: worseEffects(tail.effects, next.effects) };
  if (next.error) {
    merged.error=tail.error??next.error;
    merged.count=(typeof tail.count === 'number' ? tail.count : 1)+1;
    merged.firstPos=tail.firstPos??next.firstPos;
    merged.lastPos=next.lastPos??tail.lastPos;
    merged.hint=next.hint??tail.hint;
  } else {
    merged.calls=(typeof tail.calls === 'number' ? tail.calls : 1)+1;
    const tPos=tail.firstPos??tail.pos;
    const nPos=next.lastPos??next.pos;
    if (tPos!==undefined || nPos!==undefined) {
      merged.firstPos=tPos??nPos;
      merged.lastPos=nPos??tPos;
      delete merged.pos;
    }
  }
  if (tail.recovered_blocked || next.recovered_blocked) {
    const combined: Record<string, number> = Object.create(null);
    for (const src of [asRec(tail.recovered_blocked), asRec(next.recovered_blocked)]) {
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
    const a = tail[k], b = next[k];
    if (typeof a==='number' && typeof b==='number') merged[k]=a+b;
  }
  if (typeof tail.confirmed==='boolean' && typeof next.confirmed==='boolean') merged.confirmed=tail.confirmed && next.confirmed;
  for (const k of STATE_FIELDS) if (next[k]==null && tail[k]!=null) merged[k]=tail[k];
  const unconfirmed=mergeUnconfirmed(tail.unconfirmed,next.unconfirmed);
  if (unconfirmed!==undefined) merged.unconfirmed=unconfirmed;
  return merged;
}
const clip=(s: unknown, n: number): unknown => typeof s==='string' && s.length>n ? s.slice(0,Math.max(0,n-3))+'...' : s;
function fitRecord(record: DiagnosticRow, cap: number): { value: DiagnosticRow | null; line: string; truncatedChars: number } {
  const full=typeof record==='string' ? record : JSON.stringify(record);
  const fitted=(value: DiagnosticRow | null, line: string)=>({value,line,truncatedChars:full.length-line.length});
  if (cap<2) return fitted(null,'');
  if (full.length<=cap) return fitted(record,full);
  if (typeof record==='string') {
    const line=String(clip(record,cap));
    return fitted(line,line);
  }
  const trim=(obj: Record<string, unknown>)=>JSON.stringify(obj);
  const candidate: Record<string, unknown> = { ...record };
  const errRec = asRec(candidate.error);
  if (errRec) candidate.error={ code:errRec.code, message:clip(errRec.message,80) };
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
  const errRec2 = asRec(candidate.error);
  if (errRec2) candidate.error={ code:errRec2.code, message:clip(errRec2.message,28) };
  line=trim(candidate);
  if (line.length<=cap) return fitted(candidate,line);
  const minimal: Record<string, unknown>={};
  const errRec3 = asRec(candidate.error);
  if (errRec3) candidate.error={code:errRec3.code};
  for (const k of ['error','code','effects','status','id','ticket_id','tickets','unconfirmed','at','retryOn','remaining','missing','blocker','firstBlocker',
    'reason',...NUMERIC_TOTALS,'count','calls','pos','omitted','errors','confirmedProgress','recovered_blocked']) {
    if (candidate[k]==null) continue;
    minimal[k]=candidate[k];
    if (trim(minimal).length>cap) {
      // Keep an actual cell/item when a long list or deficit map cannot fit.
      if (Array.isArray(candidate[k]) && candidate[k].length) minimal[k]=candidate[k].slice(0,1);
      else if (k==='missing' && typeof candidate[k]==='object') minimal[k]=Object.fromEntries(Object.entries(candidate[k] as Record<string, unknown>).slice(0,1));
      if (trim(minimal).length>cap) delete minimal[k];
    }
  }
  line=trim(minimal);
  return fitted(minimal,line);
}
export class DiagnosticLedger {
  limit: number;
  rows: LedgerRow[];
  size: number;
  omitted: number;
  chars: number;
  evictedProgress: Record<string, number>;
  evictedUnconfirmed: unknown[];
  evictedErrors: Record<string, number>;
  evictedEffects: string;

  constructor(limit: number) {
    this.limit=limit; this.rows=[]; this.size=0; this.omitted=0; this.chars=0;
    this.evictedProgress=Object.create(null); this.evictedUnconfirmed=[];
    this.evictedErrors=Object.create(null); this.evictedEffects=FX.CONFIRMED;
  }
  _recordEvicted(record: Record<string, unknown>) {
    addConfirmedTotals(this.evictedProgress,record);
    if (record.unconfirmed!=null) {
      const items=Array.isArray(record.unconfirmed)?record.unconfirmed:[record.unconfirmed];
      for (const u of items) {
        if (this.evictedUnconfirmed.length<6) this.evictedUnconfirmed.push(u);
      }
    }
    const errRec = asRec(record.error);
    if (typeof errRec?.code === 'string') this.evictedErrors[errRec.code]=(this.evictedErrors[errRec.code]??0)+1;
    this.evictedEffects=worseEffects(this.evictedEffects,record.effects);
  }
  _prefix() {
    if (!this.omitted) return null;
    const obj: Record<string, unknown> = { omitted:this.omitted };
    if (Object.keys(this.evictedProgress).length) obj.confirmedProgress={ ...this.evictedProgress };
    if (this.evictedUnconfirmed.length) obj.unconfirmed=[...this.evictedUnconfirmed];
    if (Object.keys(this.evictedErrors).length) obj.errors={ ...this.evictedErrors };
    if (this.evictedEffects!==FX.CONFIRMED) obj.effects=this.evictedEffects;
    return fitRecord(obj,this.limit);
  }
  add(record: Record<string, unknown>, key?: string | null, { isClean = false, classification = classifyDiagnosticRow(record) }: { isClean?: boolean; classification?: 'hard' | 'soft' | 'diagnostic' | 'clean' } = {}) {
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
        const prevCalls = typeof first.calls === 'number' ? first.calls : 1;
        const nextCalls = typeof record.calls === 'number' ? record.calls : 1;
        record={...first,calls:prevCalls+nextCalls,...(recovered_blocked ? {recovered_blocked} : {})};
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
    const row: LedgerRow = { record,value,key,line,priority,isClean };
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
  records(): DiagnosticRow[] {
    const prefix=this._prefix();
    const rows=this.rows.map(({value})=>value);
    if (prefix?.line && prefix.line.length+this.size<=this.limit) rows.unshift(prefix.value);
    return rows.filter((v): v is DiagnosticRow => Boolean(v));
  }
}

const DEFAULT_QUIESCE_TIMEOUT_MS = 300;
const MAX_QUIESCE_TIMEOUT_MS = 600;
const DEFAULT_MAX_WORKER_RSS_BYTES = 192 * 1024 * 1024;
const DEFAULT_IDLE_TIMEOUT_MS = 25_000;

export class ScriptRunner {
  engine: JsEnginePort;
  wallMs: number;
  idleTimeoutMs: number | null;
  stderrMaxChars: number;
  returnedMaxChars: number;
  quiesceTimeoutMs: number;
  maxWorkerRssBytes: number;
  overrideDir: string | null | undefined;
  onOverrideLoaded: ((details: PlaybookOverrideDetail[]) => void) | null;
  onTrace: ((event: Record<string, unknown>) => void) | null;
  pendingHandoff: Promise<void> | null = null;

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
  }: ScriptRunnerOptions={}) {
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
  run(sourceOrOpts: string | ScriptRunOptions, dispatchOrOpts?: ScriptDispatchFn | ScriptRunOptions, extraOpts: ScriptRunOptions = {}) {
    const dispatch: ScriptDispatchFn = typeof dispatchOrOpts === 'function' ? dispatchOrOpts : (dispatchOrOpts?.dispatch ?? (() => ({})));
    const opts = typeof dispatchOrOpts === 'function' ? extraOpts : (dispatchOrOpts ?? {});
    return this.start(sourceOrOpts, dispatch, opts).done;
  }
  start(sourceOrOpts: string | ScriptRunOptions, dispatchOrOpts?: ScriptDispatchFn | ScriptRunOptions, extraOpts: ScriptRunOptions = {}) {
    const dispatch: ScriptDispatchFn = typeof dispatchOrOpts === 'function' ? dispatchOrOpts : (dispatchOrOpts?.dispatch ?? (() => ({})));
    const opts: ScriptRunOptions = typeof dispatchOrOpts === 'function'
      ? extraOpts
      : { ...(dispatchOrOpts && typeof dispatchOrOpts === 'object' ? dispatchOrOpts : {}), ...extraOpts };
    const inv: ScriptRunOptions = typeof sourceOrOpts === 'string'
      ? { ...opts, code: sourceOrOpts }
      : { ...opts, ...(sourceOrOpts && typeof sourceOrOpts === 'object' && !Array.isArray(sourceOrOpts) ? sourceOrOpts : {}) };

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

    let code: string;
    let preloadCode: string | null = null;
    let preloadHash: string | null = null;
    let preloadTrusted = false;
    let overridesApplied: string[] = [];
    let overrideDetails: PlaybookOverrideDetail[] = [];
    let splitBudgets = false;
    let maxWriteCalls: number | null = null;
    let maxReadCalls: number | null = null;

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
    const actionGapsMs: number[] = [];
    const phases: Record<string, unknown> = { action_gaps_ms: actionGapsMs };
    const controller=new AbortController();
    let api_calls=0, write_calls=0, read_calls=0, say_calls=0;
    let stdout='', returned: unknown = null, lastCheckpoint: unknown = undefined, outOmitted=0, outLines=0, retOmitted=0;
    let effects: string = FX.CONFIRMED, inFlightWrite: InFlightWrite | null = null, terminal: TerminalState | null = null, draining=false, queue: Promise<void> = Promise.resolve(), lastFinish: number | undefined;
    let nonConfirmedWrites=0, writeFenced=false;
    const fencedBlockCells = new Map<string, { op: RunnerOpContext; trackedByVerifier: boolean }>();
    const confirmedTotals: Record<string, number> = Object.create(null);
    const recoveredBlocked: Record<string, number> = Object.create(null);
    const diagnosticReasons: Record<string, number> = Object.create(null);
    const pendingNotSent = new Map<string, PendingNotSentEntry[]>();
    let lastRemaining: unknown = undefined, firstBlocker: Record<string, unknown> | null = null;
    const recordDiagReason=(id: string, reason: unknown)=>{
      if (!id || typeof reason !== 'string' || !reason) return;
      const rk=`${id}:${reason}`;
      diagnosticReasons[rk]=(diagnosticReasons[rk]??0)+1;
    };
    const unconfirmedLedger = new UnconfirmedEvidenceCollector();
    const recordUnconfirmed = (item: unknown) => unconfirmedLedger.add(item);
    const recordConfirmedFields=(src: Record<string, unknown>)=>{
      addConfirmedTotals(confirmedTotals,src);
    };
    const recordRemaining=(rem: unknown)=>{
      if (rem===undefined || rem===null) return;
      if (Array.isArray(rem)) {
        lastRemaining=rem.length>6?{ count:rem.length, sample:rem.slice(0,3) }:[...rem];
      } else {
        lastRemaining=rem;
      }
    };
    const recordBlocker=(entry: Record<string, unknown> | null)=>{
      if (firstBlocker || !entry) return;
      firstBlocker=entry;
    };
    const flushPendingNotSent=(targetKey: string | null = null)=>{
      const flushList=(entries: PendingNotSentEntry[])=>{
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
    const tasks=new Set<Promise<void>>(), failures=new Map<number, NormalizedError>();
    const quiesced=Promise.withResolvers<EngineQuiescedFrame>(), receiptReady=Promise.withResolvers<void>();
    let quiesceFrame: EngineQuiescedFrame | null = null, hostPendingAtDone=0, finalizing=false, canceledDuringFinalize=false;
    let workerFinishedCleanly=false, preStartRejected=false;
    let softYielded=false, softYieldPromise: Promise<Record<string, unknown>> | null = null;
    let child: EngineHandle, wallTimer: ReturnType<typeof setTimeout> | undefined, idleTimer: ReturnType<typeof setTimeout> | undefined;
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
    const finish=(state: string, error: unknown, logged=false)=>{
      if (terminal) return;
      flushPendingNotSent();
      terminal={state,...(error ? {error:normalizeError(error)} : {})};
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
          ...(args.pos ? {at:args.pos} : {})});
        inFlightWrite=null;
      }
      controller.abort(error);
    };
    const isQuiescentWorker=(frame: EngineQuiescedFrame | null): boolean => Boolean(
      frame &&
      frame.ok===true &&
      frame.tainted!==true &&
      frame.pendingRpc===0 &&
      Number.isFinite(frame.rssBytes) &&
      frame.rssBytes<=this.maxWorkerRssBytes
    );
    const waitForQuiesce=async(): Promise<EngineQuiescedFrame | null> =>{
      if (quiesceFrame) return quiesceFrame;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          quiesced.promise,
          child.exited.then(()=>null),
          new Promise<null>(resolve=>{ timer=setTimeout(()=>resolve(null),this.quiesceTimeoutMs); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    const end=(state: string, error?: unknown, logged?: boolean)=>{
      const errCode = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code
        : undefined;
      if (finalizing) {
        if (state!==J.OK || error) {
          canceledDuringFinalize=true;
          emitTrace({
            cat: 'runner',
            event: 'runner.kill',
            level: 'warn',
            ok: false,
            reason: errCode ?? state,
            detail: { pid: child?.pid ?? null, state, canceledDuringFinalize: true },
          });
          child.kill('__runner_traced__');
        }
        return;
      }
      if (terminal) return;
      clearTimeout(wallTimer);
      clearIdleTimer();
      const cleanNonOk=state===J.ERROR && workerFinishedCleanly && (!errCode || !NON_POOLABLE_ERROR_CODES.has(errCode));
      const cleanStopped=state===J.STOPPED && !error && (workerFinishedCleanly || isQuiescentWorker(quiesceFrame));
      const mayPool=(state===J.OK && !error || cleanNonOk || cleanStopped) && !inFlightWrite && hostPendingAtDone===0 && typeof child.release==='function';
      if (!mayPool) {
        finish(state,error,logged);
        emitTrace({
          cat: 'runner',
          event: 'runner.kill',
          level: 'warn',
          ok: false,
          reason: errCode ?? state,
          detail: { pid: child?.pid ?? null, state, hostPendingAtDone },
        });
        child.kill('__runner_traced__');
        return;
      }
      if (preStartRejected) {
        finish(state,error,logged);
        child.release?.();
        receiptReady.resolve();
        return;
      }
      finalizing=true;
      finish(state,error,logged);
      const handoff=waitForQuiesce().then(frame=>{
        finalizing=false;
        if (canceledDuringFinalize) return;
        if (isQuiescentWorker(frame)) {
          child.release?.();
        } else {
          const rssExceeded = Boolean(frame && Number.isFinite(frame.rssBytes) && frame.rssBytes > this.maxWorkerRssBytes);
          if (rssExceeded && frame) {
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
    function account(certainty: unknown) {
      if (certainty===FX.UNKNOWN || (effects===FX.CONFIRMED && certainty===FX.PARTIAL)) effects=certainty as string;
    }
    const initialTactical = inv.getTactical?.(true) ?? null;
    let lastSentTactical: TacticalFrame | null = initialTactical;
    const sameTacticalSig = (a: TacticalFrame | null, b: TacticalFrame | null) => {
      if (a === b) return true;
      if (!a || !b) return false;
      return a.epoch === b.epoch && a.dimension === b.dimension && a.rev === b.rev;
    };
    const perform=async ({n,id,args,argsJson,oversize}: EngineCallFrame)=>{
      if (terminal || draining) return;
      const write=kinds.get(id)==='write';
      const op: RunnerOpContext = {signal:controller.signal,...(inv.mutationRecord && { mutationRecord:inv.mutationRecord })};
      let started=false;
      let targetKey: string | null = null;
      let resolvedArgs: unknown = args;
      const reply=(fields: { value?: unknown; error?: unknown })=>{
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
        if (write && fencedBlockCells.size > 0) {
          const targetPt = posOf(valid);
          const targetCellKey = targetPt ? cellKeyOf(targetPt) : null;
          if (targetCellKey && fencedBlockCells.has(targetCellKey)) {
            const prior = fencedBlockCells.get(targetCellKey)!;
            const settledByVerifier = Boolean(
              prior.trackedByVerifier &&
              !prior.op.hasActiveWriteFence?.() &&
              !prior.op.mutationRecord?.hasPendingMutation()
            );
            if (settledByVerifier) {
              fencedBlockCells.delete(targetCellKey);
            } else {
              throw new ContractError(E.UNCONFIRMED_EFFECT,'Earlier write to this cell is unconfirmed; inspect before retrying.',{
                details:{ dispatch:'notSent',wholeCallNotSent:true,effects:FX.CONFIRMED,pos:targetPt },
              });
            }
          }
        }
        if (write) { targetKey=notSentTargetKey(id,valid); inFlightWrite={id,args:compactArgs(valid),op}; started=true; }
        const now=performance.now();
        if (lastFinish!==undefined) actionGapsMs.push(now-lastFinish);
        let value: unknown = await dispatch(id,valid,op);
        if (terminal) return;
        let valueRec = asRec(value);
        if (started) {
          const fenceScope = classifyWriteFenceScope(id, valid, op, valueRec);
          if (fenceScope.global) {
            writeFenced=true;
          } else if (fenceScope.cells.length > 0) {
            const trackedByVerifier = Boolean(op.mutationRecord?.hasPendingMutation() || op.hasActiveWriteFence?.());
            for (const ck of fenceScope.cells) fencedBlockCells.set(ck, { op, trackedByVerifier });
          }
          if ((fenceScope.global || fenceScope.cells.length > 0) && valueRec?.effects!==FX.UNKNOWN) {
            valueRec = { ...(valueRec ?? {}), effects: FX.UNKNOWN };
            value = valueRec;
          }
        }
        if (softYielded && valueRec?.dispatch==='notSent' && valueRec?.reason==='yielded_to_owner') {
          return;
        }
        if (id==='mc.say' && valueRec?.sent!==false && valueRec?.status!=='blocked') say_calls++;
        if (write) {
          const row=summary(id,inFlightWrite!.args,valueRec);
          account(row.effects);
          recordConfirmedFields(row);
          if (row.remaining!==undefined) recordRemaining(row.remaining);
          if (hasUnconfirmedEvidence(valueRec)) unconfirmedLedger.addFromContainer(valueRec);
          else if (row.unconfirmed!==undefined) recordUnconfirmed(row.unconfirmed);
          const isRecoverableMoveDiag=id==='mc.move' && !row.error && row.effects!==FX.UNKNOWN &&
            !hasUnconfirmedEvidence(row) && (row.status==='blocked' || row.effects===FX.PARTIAL || row.reached===false);
          const isWholeNotSentBlock=row.status==='blocked' && row.effects===FX.CONFIRMED &&
            (valueRec?.dispatch==='notSent' || valueRec?.wholeCallNotSent===true) &&
            !hasUnconfirmedEvidence(row) && row.partial!==true;
          if (!isHardLedgerDiagnostic(row) && (isRecoverableMoveDiag || isWholeNotSentBlock) && targetKey !== null) {
            const reason=typeof row.reason === 'string' ? row.reason : (row.effects===FX.PARTIAL ? 'partial_move' : 'blocked');
            recordDiagReason(id,reason);
            const blocker: Record<string, unknown> = {
              id,
              status:row.status,
              ...(row.reason ? {reason:row.reason} : {}),
              ...(row.retryOn ? {retryOn:row.retryOn} : {}),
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
              pendingNotSent.delete(targetKey!);
              const reasonCounts: Record<string, number> = Object.create(null);
              let previousEffects: string = FX.CONFIRMED;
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
                ...(row.status ? {status:row.status} : {}),
                ...(row.reason ? {reason:row.reason} : {}),
                ...(row.retryOn ? {retryOn:row.retryOn} : {}),
                ...(row.at!==undefined && {at:row.at}),
                ...(row.blocker!==undefined && {blocker:row.blocker}),
              });
            }
            ledger.add(row,okKey(valid,row));
          }
        } else if ((typeof valueRec?.status === 'string' && ['blocked','partial','unconfirmed','interrupted'].includes(valueRec.status)) || valueRec?.effects===FX.UNKNOWN) {
          const row=summary(id,compactArgs(valid),valueRec);
          recordDiagReason(id,row.reason ?? row.status);
          ledger.add(row);
        }
        reply({ value });
      } catch (err: unknown) {
        if (terminal) return;
        const error=normalizeError(err);
        const rawDetails = err && typeof err === 'object' && 'details' in err ? (err as { details?: unknown }).details : undefined;
        const detail = asRec(rawDetails) ?? asRec(error.details) ?? {};
        if (
          softYielded &&
          detail.reason==='yielded_to_owner' &&
          (detail.dispatch==='notSent' || detail.wholeCallNotSent===true)
        ) {
          return;
        }
        const resolvedArgsRec = asRec(resolvedArgs) ?? {};
        const fenceScope = started ? classifyWriteFenceScope(id, resolvedArgsRec, op, detail) : { global: false, cells: [] };
        const unresolved = fenceScope.global || fenceScope.cells.length > 0;
        const trackedByVerifier = Boolean(op.mutationRecord?.hasPendingMutation() || op.hasActiveWriteFence?.());
        if (fenceScope.global) {
          writeFenced = true;
        } else if (fenceScope.cells.length > 0) {
          for (const ck of fenceScope.cells) fencedBlockCells.set(ck, { op, trackedByVerifier });
        } else if (started && error.code === E.UNCONFIRMED_EFFECT) {
          const isBlockCap = id === 'mc.dig' || (id === 'mc.use' && resolvedArgsRec.via === 'block');
          const pt = isBlockCap && detail.cursorUnknown !== true
            ? (posOf(resolvedArgsRec) ?? position(detail.pos) ?? position(detail.at))
            : undefined;
          if (pt) fencedBlockCells.set(cellKeyOf(pt), { op, trackedByVerifier });
          else writeFenced = true;
        }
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
          if (certainty===FX.UNKNOWN && hasUnconfirmedEvidence(detail)) unconfirmedLedger.addFromContainer(detail);
          else if (row.unconfirmed!==undefined) recordUnconfirmed(row.unconfirmed);
          recordBlocker({
            id,
            code:error.code,
            ...(row.status ? {status:row.status} : {}),
            ...(row.reason ? {reason:row.reason} : {}),
            ...(row.retryOn ? {retryOn:row.retryOn} : {}),
            ...(at!==undefined && {at}),
            ...(row.blocker!==undefined && {blocker:row.blocker}),
          });
        }
        ledger.add(row,JSON.stringify(['err',id,error.code,certainty,row.status,row.reason,row.retryOn,row.missing,row.blocker]));
        reply({ error });
      } finally { lastFinish=performance.now(); if (started) inFlightWrite=null; }
    };
    const receive=(frame: EngineWorkerToHostFrame)=>{
      if (frame?.type==='quiesced') {
        quiesceFrame=frame;
        quiesced.resolve(frame);
        return;
      }
      if (terminal || draining) return;
      if (frame?.type==='ready') {
        armIdleTimer(); return;
      }
      if (frame.type==='stdout') {
        armIdleTimer();
        stdout+=frame.text.slice(0,LIMITS.STDOUT_MAX_CHARS-stdout.length); return;
      }
      if (frame.type==='checkpoint') {
        armIdleTimer();
        if (typeof frame.dataJson==='string' && frame.dataJson.length<=65536) {
          try { lastCheckpoint=JSON.parse(frame.dataJson); } catch { /* ignore: malformed checkpoint JSON frame */ }
        }
        return;
      }
      if (frame.type==='call') {
        phases.first_rpc_ms??=performance.now()-start;
        const capKind=kinds.get(frame.id);
        if (splitBudgets) {
          if (capKind==='write') {
            if (typeof maxWriteCalls === 'number' && Number.isSafeInteger(maxWriteCalls) && write_calls>=maxWriteCalls) {
              end(J.ERROR,new ContractError(E.LIMIT_EXCEEDED,`${maxWriteCalls}-write-call playbook budget exhausted.`)); return;
            }
            write_calls++;
          } else {
            if (typeof maxReadCalls === 'number' && Number.isSafeInteger(maxReadCalls) && read_calls>=maxReadCalls) {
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
        if (hostPendingAtDone===0 && !inFlightWrite) workerFinishedCleanly=true;
        if (!frame.ok && typeof frame.text==='string' && /Module imports|require/.test(frame.text) && api_calls===0 && !frame.stack) {
          preStartRejected=true;
        }
        outOmitted=Math.max(0,(frame.logChars??stdout.length)-stdout.length); outLines=frame.omittedLines??0;
        retOmitted=Math.max(0,frame.length-frame.text.length);
        let error: unknown;
        try {
          if (!frame.ok) {
            const stack = typeof frame.stack === 'string' && frame.stack.length > 0 ? frame.stack : undefined;
            const known = frame.failedCall !== undefined ? failures.get(frame.failedCall) : undefined;
            if (known) {
              if (stack && known instanceof ContractError) {
                known.details = { ...(known.details && typeof known.details === 'object' ? known.details : {}), stack };
              }
              throw known;
            }
            const isSyntaxOrImportGate =
              typeof frame.text === 'string' &&
              (/Module imports|require/.test(frame.text) ||
                /^Invalid or unexpected token|^Unexpected token|^Unexpected identifier|^Unexpected end of input|^Missing initializer|^Identifier .* has already been declared/i.test(frame.text) ||
                (typeof stack === 'string' && /^SyntaxError:/m.test(stack)));
            const code = isSyntaxOrImportGate ? E.BAD_ARGUMENT : E.INTERNAL_ERROR;
            const kind = isSyntaxOrImportGate ? 'script_syntax_error' : 'script_runtime_error';
            throw new ContractError(code, frame.text, {
              details: {
                kind,
                ...(stack ? { stack } : {}),
              },
            });
          }
          returned=frame.abbreviated&&!frame.isJson ? frame.text : JSON.parse(frame.text);
        } catch (err) { error=err; }
        Promise.allSettled([...tasks]).then(()=>end(error?J.ERROR:J.OK,error,frame.failedCall !== undefined && failures.has(frame.failedCall)));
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
    const done: Promise<Record<string, unknown>> = Promise.race([receiptReady.promise,child.exited]).then(exit=>{
      clearTimeout(wallTimer);
      clearIdleTimer();
      if (!terminal) finish(J.ERROR,new ContractError(E.INTERRUPTED,(exit && typeof exit === 'object' && exit.error) ? exit.error : 'Runner exited unexpectedly.'));
      const finalTerminal = terminal!;
      phases.fork_to_ready_ms=child.forkToReadyMs; phases.worker_init_ms=child.workerInitMs;
      phases.worker_reused=child.workerReused; phases.prewarm_outcome=child.prewarmOutcome;
      phases.write_calls=write_calls;
      phases.read_calls=read_calls;
      if (overridesApplied.length) phases.overrides_applied=overridesApplied;
      if (overrideDetails.length) phases.override_details=overrideDetails;
      const truncated={stdout_chars:outOmitted,stdout_lines:outLines,stderr_chars:ledger.chars,stderr_records:ledger.omitted,returned_chars:retOmitted};
      const hasTruncation=outOmitted>0 || outLines>0 || ledger.chars>0 || ledger.omitted>0 || retOmitted>0;
      const recoverablePartialOnly=effects===FX.PARTIAL && Object.keys(recoveredBlocked).length>0;
      if (finalTerminal.state===J.OK && recoverablePartialOnly && failures.size===0 && nonConfirmedWrites===0 && unconfirmedLedger.isEmpty && !writeFenced && fencedBlockCells.size===0) {
        effects=FX.CONFIRMED;
      }
      const compactEligible=finalTerminal.state===J.OK && (effects===FX.CONFIRMED || recoverablePartialOnly) &&
        failures.size===0 && nonConfirmedWrites===0 && !hasTruncation;
      const progressSummary: Record<string, unknown> = {
        ...(Object.keys(confirmedTotals).length && { confirmed:{ ...confirmedTotals } }),
        ...(Object.keys(recoveredBlocked).length && { recovered_blocked:{ ...recoveredBlocked } }),
        ...(Object.keys(diagnosticReasons).length && { diagnostic_reasons:{ ...diagnosticReasons } }),
        ...(lastRemaining!==undefined && { remaining:lastRemaining }),
        ...(firstBlocker && { first_blocker:firstBlocker }),
        ...unconfirmedLedger.project(),
      };
      if (!unconfirmedLedger.isEmpty) attachInternalUnconfirmedEvidence(progressSummary, unconfirmedLedger.internalSnapshot());
      const result: Record<string, unknown> = {...finalTerminal,elapsed_ms:Math.round(performance.now()-start),api_calls,effects,stdout,stderr:ledger.render(),returned,truncated,...(lastCheckpoint!==undefined&&{lastCheckpoint})};
      return Object.defineProperties(result,{
        phases:{value:phases},
        compactEligible:{value:compactEligible},
        progress:{value:Object.keys(progressSummary).length?progressSummary:null},
        stderrRows:{value:ledger.records()},
        overrideDetails:{value:overrideDetails},
      });
    });
    const startFrame={
      type:'start' as const,
      code,
      ids:[...kinds.keys()],
      maxCalls:LIMITS.RUN_SCRIPT_MAX_API_CALLS,
      stdoutLimit:LIMITS.STDOUT_MAX_CHARS,
      returnedLimit:effectiveReturnedMaxChars,
      wallMs:effectiveWallMs,
      tactical:initialTactical,
      ...(preloadCode ? { preloadCode, ...(preloadHash ? { preloadHash } : {}), ...(preloadTrusted ? { preloadTrusted:true } : {}) } : {}),
      ...(splitBudgets ? { writeIds:[...WRITE_CAPABILITY_IDS], maxWriteCalls: maxWriteCalls ?? undefined, maxReadCalls: maxReadCalls ?? undefined } : {}),
    };
    if (!terminal && !(this.engine instanceof ChildProcessEngine)) {
      try {
        if (typeof startFrame.preloadCode === 'string' && startFrame.preloadCode.length > 0 && startFrame.preloadTrusted !== true) {
          assertNoModuleImports(startFrame.preloadCode, { isAsyncRoot: false });
        }
        assertNoModuleImports(startFrame.code, { isAsyncRoot: true });
      } catch (err: unknown) {
        end(J.ERROR, new ContractError(E.BAD_ARGUMENT, err instanceof Error ? err.message : String(err)));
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
