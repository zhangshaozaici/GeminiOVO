import { isHighValueDrop } from '../contracts/index.js';

const fields=['position','vitals','equipment','inventory','effects','env','nearby','active_job','turn'];
const LEGACY_TAGS: Record<string, string>={position:'position',vitals:'vitals',equipment:'equipment',inventory:'inventory',effects:'effects',env:'env',nearby:'nearby',active_job:'active_job',turn:'turn'};
const COMPACT_KEYS: Record<string, string>={position:'p',vitals:'v',equipment:'eq',inventory:'i',effects:'e',env:'w',nearby:'n',active_job:'j',turn:'t'};
const EQUIP_SLOTS=[['hand','h'],['offhand','o'],['head','hd'],['torso','t'],['legs','l'],['feet','f']];
const r1=(n: number): number=>Number.isFinite(n)?Number(n.toFixed(1)):n;
function stable(value: any): string {
  if (value===undefined) return 'null';
  if (Array.isArray(value)) return '['+value.map(stable).join(',')+']';
  if (value && typeof value==='object') return '{'+Object.keys(value).sort()
    .map(k=>JSON.stringify(k)+':'+stable(value[k])).join(',')+'}';
  return JSON.stringify(value);
}
const xml=(text: string): string=>text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const tag=(field: string, json: string): string=>'<'+field+'>'+xml(json)+'</'+field+'>';
const hostile=new Set(('blaze cave_spider creeper drowned elder_guardian ender_dragon enderman endermite evoker ghast guardian '+
  'hoglin husk magma_cube phantom piglin_brute pillager ravager shulker silverfish skeleton slime spider stray '+
  'vex vindicator warden witch wither wither_skeleton zoglin zombie zombie_villager').split(' '));
const dirs=['N','NE','E','SE','S','SW','W','NW'];
const cleanDropItem=(e: any): string | null=>(typeof e?.item==='string' && e.item.length>0 ? e.item.replace(/^minecraft:/,'') : null);
const rank=(e: any, dropItem: string | null): number=>e.related===true ? 0 : e.type==='hostile'||hostile.has(e.name) ? 1 : e.type==='player' ? 2 : (dropItem && isHighValueDrop(dropItem) ? 3 : 4);
function nearbyProjection(entries: any, pos: any, previous: Map<string, any>, compact = false) {
  if (!Array.isArray(entries)) return {value:entries,memory:new Map<string, any>()};
  const literals: any[]=[], focus: any[]=[], counts=new Map<string, number>(), memory=new Map<string, any>(), instances=new Map<string, number>();
  for (const e of entries) {
    if (!e || typeof e!=='object') { literals.push(e); continue; }
    const x=e.pos?.x-pos?.x, y=e.pos?.y-pos?.y, z=e.pos?.z-pos?.z;
    const distance=Math.hypot(x,y,z);
    const dropItem=cleanDropItem(e);
    const dropCount=dropItem && Number.isFinite(e.count) && e.count>0 ? Math.round(e.count) : 1;
    focus.push({e,dropItem,dropCount,rank:rank(e,dropItem),distance:Number.isFinite(distance)?distance:e.distance??0,x,y,z});
  }
  focus.sort((a,b)=>a.rank-b.rank || a.distance-b.distance);
  const shown: any[]=[];
  let promotedDrops=0;
  for (const {e,dropItem,dropCount,rank,distance,x,y,z} of focus) {
    if (rank===3) {
      if (promotedDrops>=3 || shown.length>=8) {
        counts.set(dropItem,(counts.get(dropItem)??0)+dropCount);
        continue;
      }
      promotedDrops++;
      const label=dropCount>1 ? `drop:${dropItem}×${dropCount}` : `drop:${dropItem}`;
      const dir=dirs[(Math.round(Math.atan2(x,-z)*4/Math.PI)+8)%8], dy=Math.round(y)||0;
      const ordinal=instances.get(label)??0; instances.set(label,ordinal+1);
      const key=JSON.stringify(e.id!==undefined?[e.id]:[label,'drop',ordinal]);
      const last=previous.get(key);
      const dist=distance>2 && last && last.dir===dir && last.dy===dy && Math.abs(distance-last.dist)<1.5
        ? last.dist : Math.round(distance);
      memory.set(key,{dir,dist,dy});
      if (compact) {
        const tuple: any[]=[label,dir,dist];
        if (dy) tuple.push('dy:'+dy);
        shown.push({rank,n:label,d:dist,dir,tuple});
      } else {
        shown.push({rank,name:label,type:'drop',dir,dist,...(dy&&{dy})});
      }
      continue;
    }
    const name=e.name??e.type??'other';
    if (rank===4 || shown.length===8) {
      if (dropItem) {
        counts.set(dropItem,(counts.get(dropItem)??0)+dropCount);
      } else {
        counts.set(name,(counts.get(name)??0)+1);
      }
      continue;
    }
    const dir=dirs[(Math.round(Math.atan2(x,-z)*4/Math.PI)+8)%8], dy=Math.round(y)||0;
    const ordinal=instances.get(name)??0; instances.set(name,ordinal+1);
    const key=JSON.stringify(e.id!==undefined?[e.id]:[name,e.type,ordinal]);
    const last=previous.get(key);
    const dist=distance>2 && last && last.dir===dir && last.dy===dy && Math.abs(distance-last.dist)<1.5
      ? last.dist : Math.round(distance);
    memory.set(key,{dir,dist,dy});
    if (compact) {
      const tuple: any[]=[name,dir,dist];
      if (e.type&&e.type!=='mob') tuple.push(e.type);
      if (dy) tuple.push('dy:'+dy);
      if (e.related===true) tuple.push('rel');
      shown.push({rank,n:name,d:dist,dir,tuple});
    } else {
      shown.push({rank,name,type:e.type,dir,dist,...(dy&&{dy}),...(e.related===true&&{related:true})});
    }
  }
  if (compact) {
    shown.sort((a,b)=>a.rank-b.rank || a.d-b.d || a.n.localeCompare(b.n) || String(a.dir).localeCompare(String(b.dir)));
    const value=[...literals,...shown.map(s=>s.tuple)];
    if (counts.size) value.push({sum:[...counts.keys()].sort().map(k=>k+'×'+counts.get(k)).join(',')});
    return {value,memory};
  }
  shown.sort((a,b)=>a.rank-b.rank || a.dist-b.dist || a.name.localeCompare(b.name) || String(a.dir).localeCompare(String(b.dir)));
  const value=[...literals,...shown.map(({rank,...e})=>e)];
  if (counts.size) value.push({summary:[...counts.keys()].sort().map(k=>k+'×'+counts.get(k)).join(',')});
  return {value,memory};
}
function effectsProjection(value: any): any {
  const bucket=(e: any)=>e?.duration>100 ? {...e,duration:Math.ceil(e.duration/100)*100} : e;
  if (Array.isArray(value)) return value.map(bucket).sort((a,b)=>String(a?.id).localeCompare(String(b?.id)));
  if (value && typeof value==='object') return Object.fromEntries(Object.entries(value).map(([k,e])=>[k,bucket(e)]));
  return value;
}
function compactPositionProjection(position: any): any {
  if (position===null || position===undefined) return null;
  if (typeof position!=='object') return position;
  const coords=position.pos && typeof position.pos==='object' ? position.pos : position;
  const arr: any[]=Number.isFinite(coords.y)
    ? [r1(coords.x??0),r1(coords.y),r1(coords.z??0)]
    : [r1(coords.x??0),r1(coords.z??0)];
  if (position.dimension) arr.unshift(position.dimension);
  return arr;
}
function compactVitalsProjection(vitals: any): any {
  if (vitals===null || vitals===undefined) return null;
  if (typeof vitals!=='object') return vitals;
  const out: Record<string, any>={};
  if (vitals.health!==undefined) out.hp=r1(vitals.health);
  if (vitals.food!==undefined) out.food=r1(vitals.food);
  for (const [k,v] of Object.entries(vitals)) {
    if (k!=='health' && k!=='food') out[k]=v;
  }
  return out;
}
function compactEquipmentProjection(equipment: any): Record<string, any> {
  if (!equipment || typeof equipment !== 'object') return {};
  const out: Record<string, any> = {};
  for (const [src, dst] of EQUIP_SLOTS) {
    const v = equipment[src] ?? equipment[dst] ?? null;
    if (v != null && v !== '') out[dst] = v;
  }
  return out;
}
function compactTurnProjection(turn: any): Record<string, any> | null {
  if (!turn || typeof turn !== 'object') return null;
  const out: Record<string, any> = {};
  if (turn.phase) out.ph = turn.phase;
  if (turn.intent) out.in = turn.intent;
  if (turn.reason) out.rs = turn.reason;
  if (Number.isSafeInteger(turn.queue_len) && turn.queue_len > 0) out.q = turn.queue_len;
  if (turn.queue_paused) out.qp = true;
  if (turn.trigger) out.tr = turn.trigger;
  return Object.keys(out).length ? out : null;
}
function objectSlotDelta(from: string, to: string): any {
  const prev = JSON.parse(from);
  const next = JSON.parse(to);
  if (!prev || !next || typeof prev !== 'object' || typeof next !== 'object' || Array.isArray(prev) || Array.isArray(next)) {
    return next;
  }
  const diff: Record<string, any> = Object.create(null);
  for (const k of new Set([...Object.keys(prev), ...Object.keys(next)])) {
    if (stable(prev[k]) === stable(next[k])) continue;
    diff[k] = next[k] ?? null;
  }
  return diff;
}
function extractProjectedDimension(posJson: string, compact: boolean): string | null {
  const p = JSON.parse(posJson);
  if (!p) return null;
  if (compact) return Array.isArray(p) && typeof p[0] === 'string' ? p[0] : null;
  return typeof p === 'object' ? (p.dimension ?? null) : null;
}
function hostileSignature(nearbyVal: any): string {
  if (!Array.isArray(nearbyVal)) return '[]';
  const hostiles = nearbyVal.filter((entry) => {
    if (Array.isArray(entry)) {
      const name = entry[0];
      return (typeof name === 'string' && hostile.has(name)) || entry.includes('hostile');
    }
    if (entry && typeof entry === 'object' && !('sum' in entry) && !('summary' in entry)) {
      return entry.type === 'hostile' || hostile.has(entry.name);
    }
    return false;
  });
  return stable(hostiles);
}
function hasCriticalChange(baseline: Record<string, string>, snapshot: Record<string, string>, projected: Record<string, any>, compact: boolean): boolean {
  if (snapshot.vitals !== baseline.vitals) return true;
  if (snapshot.effects !== baseline.effects) return true;
  if (snapshot.equipment !== baseline.equipment) return true;
  if (snapshot.active_job !== baseline.active_job) return true;
  if (snapshot.turn !== baseline.turn) return true;
  if (extractProjectedDimension(baseline.position, compact) !== extractProjectedDimension(snapshot.position, compact)) {
    return true;
  }
  if (hostileSignature(JSON.parse(baseline.nearby)) !== hostileSignature(projected.nearby)) {
    return true;
  }
  return false;
}
function isEmptyCompactValue(field: string, value: any): boolean {
  if (field==='position' || field==='vitals' || field==='env' || field==='active_job' || field==='turn') return value===null || value===undefined;
  if (field==='inventory' || field==='equipment') return !value || (typeof value==='object' && !Array.isArray(value) && Object.keys(value).length===0);
  if (field==='effects') return !value || (Array.isArray(value)?value.length===0:typeof value==='object'&&Object.keys(value).length===0);
  if (field==='nearby') return !value || (Array.isArray(value) && value.length===0);
  return false;
}
function itemDelta(field: string, from: string, to: string, unwrap = false): string {
  let prev=JSON.parse(from), next=JSON.parse(to);
  if (!prev || !next || typeof prev!=='object' || typeof next!=='object') return to;
  if (field==='effects' && Array.isArray(prev) && Array.isArray(next)) {
    if ([...prev,...next].some(e=>e?.id==null)) return to;
    const byId=(a: any[])=>Object.fromEntries(a.map(e=>[e.id,e]));
    prev=byId(prev); next=byId(next);
  }
  const diff: Record<string, any>=Object.create(null);
  for (const k of new Set([...Object.keys(prev),...Object.keys(next)])) {
    if (stable(prev[k])===stable(next[k])) continue;
    if (field==='inventory') {
      const n=next[k]??0, delta=n-(prev[k]??0);
      diff[k]=(delta>=0?'+':'')+delta+'('+n+')';
    } else diff[k]=next[k]??null;
  }
  const json=stable(unwrap?diff:{$d:diff});
  return json.length<to.length ? json : to;
}

const POSE_DEADBAND_BLOCKS = 0.6;
const POSE_DEADBAND_RAD = (15 * Math.PI) / 180;

function extractPose(position: any) {
  if (!position || typeof position !== 'object') return null;
  const coords = position.pos && typeof position.pos === 'object' ? position.pos : position;
  const x = Number.isFinite(coords.x) ? coords.x : null;
  const y = Number.isFinite(coords.y) ? coords.y : null;
  const z = Number.isFinite(coords.z) ? coords.z : null;
  if (
    x === null &&
    y === null &&
    z === null &&
    position.dimension === undefined &&
    position.yaw === undefined &&
    position.pitch === undefined
  ) {
    return null;
  }
  return {
    dimension: position.dimension ?? null,
    x: x ?? 0,
    y: y ?? 0,
    z: z ?? 0,
    floorY: y === null ? null : Math.floor(y),
    yaw: Number.isFinite(position.yaw) ? position.yaw : null,
    pitch: Number.isFinite(position.pitch) ? position.pitch : null,
  };
}

function yawDiff(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null || b === null) return Infinity;
  let d = Math.abs(a - b) % (2 * Math.PI);
  if (d > Math.PI) d = 2 * Math.PI - d;
  return d;
}

function pitchDiff(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null || b === null) return Infinity;
  return Math.abs(a - b);
}

function withinPoseDeadband(prev: any, next: any, ignoreAngles = false): boolean {
  if (!prev || !next) return false;
  if (prev.dimension !== next.dimension) return false;
  if (prev.floorY !== next.floorY) return false;
  if (Math.hypot(next.x - prev.x, next.z - prev.z) >= POSE_DEADBAND_BLOCKS) return false;
  if (!ignoreAngles) {
    if (yawDiff(next.yaw, prev.yaw) >= POSE_DEADBAND_RAD) return false;
    if (pitchDiff(next.pitch, prev.pitch) >= POSE_DEADBAND_RAD) return false;
  }
  return true;
}

export class RuntimeStateTracker {
  compact: boolean;
  autoAnchor: boolean;
  anchorInterval: number;
  rev: number;
  anchorRev: number;
  autoDeltaCount: number;
  history: Map<number, Record<string, string>>;
  private _revCharStats: Map<number, { rawChars: number; fullChars: number }>;
  distances: Map<string, any>;
  publishedPose: ReturnType<typeof extractPose>;
  publishedPosition: any;
  _lastCompact: boolean | undefined;
  lastRenderMeta: Record<string, any> | null;
  lastRenderStats?: Record<string, any>;
  epoch?: number;
  offline?: boolean;

  constructor({ compact = false, autoAnchor = false, desktopCompact = false, anchorInterval = 8 }: { compact?: boolean; autoAnchor?: boolean; desktopCompact?: boolean; anchorInterval?: number } = {}) {
    this.compact = Boolean(compact || desktopCompact);
    this.autoAnchor = Boolean(autoAnchor || desktopCompact);
    this.anchorInterval = Number.isSafeInteger(anchorInterval) && anchorInterval >= 1 ? anchorInterval : 8;
    this.rev = 0;
    this.anchorRev = 0;
    this.autoDeltaCount = 0;
    this.history = new Map();
    this._revCharStats = new Map();
    this.distances = new Map();
    this.publishedPose = null;
    this.publishedPosition = null;
    this._lastCompact = undefined;
    this.lastRenderMeta = null;
  }
  render(state: Record<string, any>, { epoch = 0, offline = false, stale = offline, forceFull = false, baseRev, gap = false,
    compact = this.compact, autoAnchor = this.autoAnchor, desktopCompact, explicitBaseRev = false, isAutoBase = false, keepalive = false }: {
    epoch?: number; offline?: boolean; stale?: boolean; forceFull?: boolean; baseRev?: number; gap?: boolean;
    compact?: boolean; autoAnchor?: boolean; desktopCompact?: boolean; explicitBaseRev?: boolean; isAutoBase?: boolean; keepalive?: boolean;
  } = {}): string {
    const useCompact=Boolean(desktopCompact ?? compact);
    const useAutoAnchor=Boolean(desktopCompact ?? autoAnchor);
    const modeChanged=this._lastCompact!==undefined && this._lastCompact!==useCompact;
    const reset=!this.rev?'initial':epoch!==this.epoch?'epoch':offline!==this.offline?'offline_change':modeChanged?'mode_change':null;
    this._lastCompact=useCompact;
    if (reset) {
      this.history.clear();
      this._revCharStats.clear();
      this.distances.clear();
      this.publishedPose = null;
      this.publishedPosition = null;
      this.anchorRev = 0;
      this.autoDeltaCount = 0;
    }
    const hasBaseRev = Number.isSafeInteger(baseRev) && baseRev! >= 1;
    const baseline = !reset && !gap && !forceFull && hasBaseRev ? this.history.get(baseRev!) : undefined;
    const last = this.history.get(this.rev);

    const nextPose = extractPose(state.position);
    let effectivePosition = state.position;
    let shouldUpdatePose = true;
    if (!reset && this.publishedPose && nextPose && withinPoseDeadband(this.publishedPose, nextPose, useCompact)) {
      effectivePosition = this.publishedPosition;
      shouldUpdatePose = false;
    }

    const nearby=nearbyProjection(state.nearby,effectivePosition?.pos ?? state.position?.pos,this.distances,useCompact);
    const projected: Record<string, any>=useCompact ? {
      position:compactPositionProjection(effectivePosition),
      vitals:compactVitalsProjection(state.vitals),
      equipment:compactEquipmentProjection(state.equipment),
      inventory:state.inventory ?? {},
      effects:effectsProjection(state.effects) ?? [],
      env:state.env ?? null,
      nearby:nearby.value ?? [],
      active_job:state.active_job ?? null,
      turn:compactTurnProjection(state.turn),
    } : {...state,position:effectivePosition,equipment:state.equipment ?? null,env:state.env ?? null,nearby:nearby.value,effects:effectsProjection(state.effects),turn:state.turn ?? null};
    const snapshot=Object.fromEntries(fields.map(f=>[f,stable(projected[f])]));

    const isSlimKeepaliveCandidate = Boolean(
      useCompact &&
      keepalive === true &&
      !reset &&
      !gap &&
      !forceFull &&
      hasBaseRev &&
      baseline &&
      (explicitBaseRev || (isAutoBase && !(useAutoAnchor && this.anchorRev > 0 && baseRev! < this.anchorRev)))
    );

    if (isSlimKeepaliveCandidate && !hasCriticalChange(baseline!, snapshot, projected, useCompact)) {
      const emitted = '<runtime_state epoch="'+epoch+'" offline="'+!!offline+'" stale="'+!!stale+'" rev="'+baseRev+'" base_rev="'+baseRev+'"/>';
      const cached = this._revCharStats.get(baseRev!);
      let fullChars = cached?.fullChars ?? 0;
      let rawChars = cached?.rawChars ?? 0;
      if (!cached) {
        const keepaliveFullHeader = '<runtime_state epoch="'+epoch+'" offline="'+!!offline+'" stale="'+!!stale+'" rev="'+baseRev+'"';
        const end = '</runtime_state>';
        let bodyChars = 2;
        let nonEmpty = 0;
        let rawBodyChars = 0;
        for (const f of fields) {
          const valJson = baseline![f];
          rawBodyChars += f.length * 2 + 5 + valJson.length;
          if (valJson !== 'null' && valJson !== '{}' && valJson !== '[]') {
            nonEmpty++;
            bodyChars += COMPACT_KEYS[f].length + 3 + valJson.length + (nonEmpty > 1 ? 1 : 0);
          }
        }
        fullChars = nonEmpty === 0 ? keepaliveFullHeader.length + 2 : keepaliveFullHeader.length + 1 + bodyChars + end.length;
        rawChars = keepaliveFullHeader.length + 1 + rawBodyChars + end.length;
      }
      this.epoch = epoch; this.offline = offline;
      this.lastRenderMeta = {
        epoch,
        rev: baseRev,
        baseRev,
        anchorRev: useAutoAnchor && this.anchorRev >= 1 ? this.anchorRev : baseRev,
        isDelta: true,
        fullReason: null,
        keepalive: true,
      };
      this.lastRenderStats = {
        rawChars,
        projectedChars: fullChars,
        fullChars,
        emittedChars: emitted.length,
        savedChars: Math.max(0, fullChars - emitted.length),
        fullReason: null,
        keepalive: true,
      };
      return emitted;
    }

    if (shouldUpdatePose) {
      this.publishedPose = nextPose;
      this.publishedPosition = state.position === undefined ? undefined : structuredClone(state.position);
    }
    this.distances=nearby.memory;
    if (!last || fields.some(f=>snapshot[f]!==last[f])) {
      this.history.set(++this.rev,snapshot);
      if (this.history.size>16) {
        for (const k of this.history.keys()) {
          if (k!==this.anchorRev) {
            this.history.delete(k);
            this._revCharStats.delete(k);
            if (this.history.size<=16) break;
          }
        }
      }
    }
    this.epoch=epoch; this.offline=offline;
    const isCriticalKeepalive = Boolean(isSlimKeepaliveCandidate);
    const fullReason =
      reset ||
      (gap
        ? 'gap'
        : forceFull
          ? 'force_full'
          : !hasBaseRev
            ? 'unconfirmed_baseline'
            : !baseline
              ? 'unknown_baseline'
              : useAutoAnchor && !explicitBaseRev && this.anchorRev > 0 && baseRev! < this.anchorRev
                ? 'anchor_mismatch'
                : useAutoAnchor && !explicitBaseRev && !isCriticalKeepalive && this.autoDeltaCount >= this.anchorInterval
                  ? 'periodic_anchor'
                  : null);
    const header='<runtime_state epoch="'+epoch+'" offline="'+!!offline+'" stale="'+!!stale+'" rev="'+this.rev+'"';
    const end='</runtime_state>';
    const legacyFields=fields.filter(f=>f!=='turn' || projected.turn!=null);
    let rawChars=header.length+1+end.length;
    for (const f of legacyFields) {
      rawChars += f.length * 2 + 5 + stable(state[f]).length;
    }
    let fullChars: number, emitted: string;
    if (useCompact) {
      if (!fullReason) {
        let fullBodyChars = 2;
        let nonEmpty = 0;
        const diffObj: Record<string, unknown>={};
        for (const f of fields) {
          if (!isEmptyCompactValue(f,projected[f])) {
            nonEmpty++;
            fullBodyChars += COMPACT_KEYS[f].length + 3 + snapshot[f].length + (nonEmpty > 1 ? 1 : 0);
          }
          if (snapshot[f]!==baseline![f]) {
            if (f==='position') {
              const basePos=JSON.parse(baseline![f]), nextPos=projected[f];
              if (Array.isArray(basePos) && Array.isArray(nextPos) &&
                  typeof basePos[0]==='string' && basePos[0]===nextPos[0]) {
                diffObj[COMPACT_KEYS[f]]=nextPos.slice(1);
              } else {
                diffObj[COMPACT_KEYS[f]]=nextPos;
              }
            } else if (f==='equipment' || f==='vitals') {
              diffObj[COMPACT_KEYS[f]]=objectSlotDelta(baseline![f],snapshot[f]);
            } else {
              const valJson=f==='inventory'||f==='effects'?itemDelta(f,baseline![f],snapshot[f],f==='inventory'):snapshot[f];
              diffObj[COMPACT_KEYS[f]]=JSON.parse(valJson);
            }
          }
        }
        fullChars = nonEmpty === 0 ? header.length + 2 : header.length + 1 + fullBodyChars + end.length;
        emitted=Object.keys(diffObj).length
          ? header+' base_rev="'+baseRev+'">'+xml(JSON.stringify(diffObj))+end
          : header+' base_rev="'+baseRev+'"/>';
      } else {
        const fullObj: Record<string, unknown>={};
        for (const f of fields) {
          if (!isEmptyCompactValue(f,projected[f])) fullObj[COMPACT_KEYS[f]]=projected[f];
        }
        const fullJson=JSON.stringify(fullObj);
        emitted=Object.keys(fullObj).length===0 ? header+'/>' : header+'>'+xml(fullJson)+end;
        fullChars=emitted.length;
      }
    } else {
      const full=header+'>'+legacyFields.map(f=>tag(LEGACY_TAGS[f],snapshot[f])).join('')+end;
      fullChars=full.length;
      emitted=full;
      if (!fullReason) {
        const changed: string[]=[];
        for (const f of fields) {
          if (snapshot[f]!==baseline![f]) {
            changed.push(tag(LEGACY_TAGS[f],f==='inventory'||f==='effects'?itemDelta(f,baseline![f],snapshot[f]):snapshot[f]));
          }
        }
        emitted=changed.length
          ? header+' base_rev="'+baseRev+'">'+changed.join('')+end
          : header+' base_rev="'+baseRev+'"/>';
      }
    }
    this._revCharStats.set(this.rev, { rawChars, fullChars });
    if (useAutoAnchor) {
      if (fullReason) {
        this.anchorRev=this.rev;
        this.autoDeltaCount=0;
      } else if (!explicitBaseRev && !isCriticalKeepalive) {
        this.autoDeltaCount+=1;
      }
    }
    this.lastRenderMeta={
      epoch,
      rev:this.rev,
      baseRev:fullReason?null:baseRev,
      anchorRev:useAutoAnchor?this.anchorRev:(fullReason?this.rev:baseRev),
      isDelta:!fullReason,
      fullReason,
      ...(isCriticalKeepalive ? { keepalive:true } : {}),
    };
    this.lastRenderStats={rawChars,projectedChars:fullChars,fullChars,emittedChars:emitted.length,
      savedChars:Math.max(0,fullChars-emitted.length),fullReason,...(isCriticalKeepalive ? { keepalive:true } : {})};
    return emitted;
  }
}
