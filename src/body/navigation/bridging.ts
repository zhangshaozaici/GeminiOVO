import { distance, isHarmlessReplaceablePlant, key, offset } from './terrain.js';
import { elevationCorridor, groundCorridor, sweptBodyClear } from './corridor.js';
import { STOP_XZ, WorldGeometry } from './work-geometry.js';
export { collectBridgeClearanceCells } from './edit-macros.js';

const BRIDGE_SEG_CAP=8;
const dirs=[[1,0],[-1,0],[0,1],[0,-1]];
const center=(p: any)=>offset(p,.5,0,.5);
const stand=(p: any)=>({...p,medium:'ground'});
const same=(a: any,b: any)=>a.x===b.x && a.y===b.y && a.z===b.z;
const air=(b: any)=>b.loaded && !b.fenced && b.isAir && b.name!=='void_air';
const clearStandCell=(b: any)=>air(b) || (b.loaded && !b.fenced && !b.isHazard && !b.isWater && !b.shapes?.length && isHarmlessReplaceablePlant(b.name));
const bank=(b: any)=>b.loaded && !b.fenced && b.isFullBlock && b.isSolidFloor && !b.isIce && !b.isHazard &&
  !b.isWater && !b.isFalling && b.name!=='slime_block';
const outletBank=(b: any)=>b.loaded && !b.fenced && b.isSolidFloor && !b.isIce && !b.isHazard &&
  !b.isWater && b.name!=='slime_block';
const dryStand=(t: any,p: any)=>bank(t.at(offset(p,0,-1,0))) && clearStandCell(t.at(p)) && clearStandCell(t.at(offset(p,0,1,0)));
const outletStand=(t: any,p: any)=>{
  const sy=t.surfaceAt(p);
  if (sy===null || Math.abs(sy-p.y)>0.15) return false;
  const sup=t.at({ x:p.x, y:Math.floor(sy-1e-6), z:p.z });
  const footY=Math.ceil(sy-1e-6);
  return outletBank(sup) && clearStandCell(t.at({ x:p.x, y:footY, z:p.z })) &&
    clearStandCell(t.at({ x:p.x, y:footY+1, z:p.z }));
};

// Inventory totals cannot authorize a particular slot. Pin both views; a moved
// stack is eligible again only when its new slot and the server ledger agree.
export function scaffoldSupply({bot,body}: any,materials: any) {
  const slots=bot?.inventory?.slots;
  if (!slots || !body?.authoritativeCount || bot.currentWindow || bot.inventory.selectedItem) return [];
  const server=body.ledger?.item ? (slot: any)=>body.ledger.item(slot) :
    (body.ledger?.inventoryStateStale ? null : new Map((body.authoritativeItems?.(bot)??[]).map((i: any)=>[i.slot,i])));
  if (!server) return [];
  const held=Number.isInteger(bot.quickBarSlot)?36+bot.quickBarSlot:bot.heldItem?.slot;
  const supply=[];
  for (let slot=9;slot<45;slot++) {
    const item=slots[slot];
    if (!item || !materials.includes(item.name)) continue;
    const confirmed=typeof server==='function'?server(slot):server.get(slot);
    if (confirmed?.name!==item.name || confirmed.count!==item.count) continue;
    const count=Math.min(confirmed.count,body.authoritativeCount(item.name));
    if (Number.isInteger(count) && count>0)
      supply.push({material:item.name,slot,count,held:slot===held && bot.heldItem?.name===item.name});
  }
  return supply;
}

// Vanilla 1.20.1 multiplies ground X/Z velocity by 0.6 * 0.91 on normal
// full blocks (including the air column beyond the lip). Exclude ice/slime.
// After releasing all direction keys, v/(1-drag) bounds the complete coast,
// independent of sneak's own ledge clipping. The target remains AIR in this proof.
const drag=.546, eps=.002;
function backAcceleration(t: any,e: any) {
  const id=t.data.attributesByName.movementSpeed.resource;
  const attr=e.attributes?.[id];
  let v=attr?.value??.1;
  // Positive modifiers only: overestimate displacement, never rely on slowness.
  const mods=attr?.modifiers??[];
  for (const m of mods) if (m.operation===0) v+=Math.max(0,m.amount);
  const base=v;
  for (const m of mods) if (m.operation===1) v+=base*Math.max(0,m.amount);
  for (const m of mods) if (m.operation===2) v*=1+Math.max(0,m.amount);
  return .3*.98*v*.1627714/(drag**3);
}

// onGround describes the LAST collision. A knockback packet or queued jump
// can already have supplied the next tick's launch, before that flag changes.
export function settledBridgeGround(t: any,e: any,{jumpQueued=false,mounted=false}: Record<string, any>={}) {
  const v=e.velocity, levitation=t.data.effectsByName.Levitation;
  return e.onGround===true && !mounted && !jumpQueued && !e.elytraFlying &&
    !e.isInWater && !e.isInLava && !e.isInWeb && !e.effects?.[levitation.id] &&
    [v?.x,v?.y,v?.z].every(Number.isFinite) && v.y<=-.003 && v.y>=-.09;
}

export function edgeBrake(t: any,m: any,e: any,{nextBack=false,jumpQueued=false,mounted=false}: Record<string, any>={}) {
  const p=e.position, v=e.velocity, s=m.support, w=e.width??.6;
  const rejected={safe:false,visible:false,ready:false,coastVisible:false,hit:null};
  if (!p || !settledBridgeGround(t,e,{jumpQueued,mounted}) ||
      Math.floor(p.y-1)!==s.y || p.y-s.y-1>1e-7 || !bank(t.at(s)) || !air(t.at(m.cells[0])) ||
      !Number.isFinite(w) || w<=0 || w>1) return rejected;
  const within=(q: any)=>{
    const across=(q.x-s.x-.5)*m.dz-(q.z-s.z-.5)*m.dx;
    const along=(q.x-s.x-.5)*m.dx+(q.z-s.z-.5)*m.dz;
    // Ground drag must be that of THIS support or its known air neighbour;
    // a lateral ice block under the centre would invalidate the bound.
    return Math.abs(across)<.5-eps && along>-.5+eps &&
      ['x','z'].every(k=>q[k]-STOP_XZ+w/2>s[k]+eps && q[k]+STOP_XZ-w/2<s[k]+1-eps);
  };
  if (!within(p)) return rejected;
  const dx=Math.sin(e.yaw), dz=Math.cos(e.yaw);
  if (nextBack && !(dx*m.dx+dz*m.dz>.998)) return rejected;
  // Bound the position after one controlled tick and after every subsequent
  // passive tick. Each axis is monotone once input is released. Include the
  // zero-input endpoint too (clipping / a lower observed movement attribute).
  const impulse=nextBack?backAcceleration(t,e):0;
  const coast=offset(p,v.x/(1-drag),0,v.z/(1-drag));
  const end=nextBack?offset(coast,impulse*dx/(1-drag),0,impulse*dz/(1-drag)):coast;
  const pose={width:w,height:e.height??1.8,dry:true};
  if (![coast,end].every(q=>within(q) && sweptBodyClear(t,p,q,pose))) return rejected;
  const g=new WorldGeometry(t), hit=g.hit('place',{feet:p,width:w,height:pose.height,eyeHeight:e.eyeHeight??1.62},
    m.cells[0],{allowSupport:(_pos: any,anchor: any)=>same(anchor,s),acceptHit:(h: any)=>!!g.hit('place',
      {feet:p,width:w,height:1.5,eyeHeight:1.27},m.cells[0],{witness:h})});
  const beyond=(q: any)=>(q.x-s.x-.5)*m.dx+(q.z-s.z-.5)*m.dz>.501;
  return {safe:true,hit,visible:!!hit,coastVisible:beyond(coast),
    ready:!!hit && Math.hypot(v.x,v.z)<.025};
}

// Allow sneak-bridging across air, water, lava, ravines, and cliffs while requiring
// the target cell to be air and the cell immediately below to be loaded (non-fenced).
function bridgeableGap(t: any,p: any) {
  if (!air(t.at(p))) return false;
  const below=t.at(offset(p,0,-1,0));
  return below.loaded && !below.fenced;
}

function bridgeRiskPenalty(t: any,cells: any) {
  let risk=0;
  for (const p of cells) {
    for (let d=1;d<=4;d++) {
      const b=t.at(offset(p,0,-d,0));
      if (!b.loaded) break;
      if (b.isLava || b.isHazard) { risk=Math.max(risk,300); break; }
      if (b.isWater) { risk=Math.max(risk,80); break; }
      if (b.shapes.length) {
        if (d>3) risk=Math.max(risk,150);
        break;
      }
      if (d===4) risk=Math.max(risk,150);
    }
  }
  return risk;
}

// A conservative cold-start prior is replaced by the engine's measured upper
// tail. Prices are milliseconds, including inventory scarcity (per block).
export const confirmationTail=(sample: any,prior: any)=>Number.isFinite(sample)&&sample>=0?sample:prior;
export const scaffoldPrep=(stack: any)=>stack?.held ? 0 : stack?.slot>=36 ? 50 : 200;
function price(moves: any,m: any,stack: any) {
  const n=m.cells.length, receipt=confirmationTail(moves.placeConfirmTailMs,300);
  const prep=scaffoldPrep(stack);
  const each=receipt+350 /* crouched positioning */+100 /* aim */+100 /* settle */+180 /* material */;
  const first=prep+each;
  const extra=m.primitive==='StairBridge' ? (m.stage==='side'?350:0)+450 : n*235;
  const risk=bridgeRiskPenalty(moves.terrain,m.cells);
  return {cost:first+risk,estimate:(n-1)*each+extra+distance(m.top,m.outlet)*235};
}
const occupies=(moves: any,a: any,b=a)=>moves.entities?.occupies?.(a,b);
const goalAt=(moves: any,p: any,t: any)=>moves.goal?.match?moves.goal.match(p,t).count>0:!!moves.goal?.isEnd?.(p,t);
function goalOnNewGround(moves: any,p: any,cells: any) {
  const t=moves.terrain, block=t.describe('dirt');
  return goalAt(moves,p,t.withChanges(new Map(cells.map((c: any)=>[key(c),block]))));
}
const dryReach=(t: any,a: any,b: any,maxDrop=1)=>Math.abs(a.y-b.y)<=.6?groundCorridor(t,center(a),center(b)):elevationCorridor(t,a,b,undefined,maxDrop);

interface BridgeStackOption {
  material: string;
  slot: number;
  count: number;
  held?: boolean;
}

interface BridgeCell {
  x: number;
  y: number;
  z: number;
}

interface BridgeMacro {
  from: BridgeCell;
  dx: number;
  dz: number;
  cells: BridgeCell[];
  outlet: unknown;
  top: BridgeCell;
  stage?: string;
  primitive?: string;
  material?: string;
  bridgehead?: boolean;
  support?: BridgeCell;
  supportFace?: BridgeCell;
  to?: unknown;
  slot?: number;
  cost?: number;
  estimate?: number;
}

type ProvedBridgeMacro = BridgeMacro & {
  material: string;
  slot: number;
  cost: number;
  estimate: number;
};

interface BridgeMoves {
  terrain: {
    at(p: unknown): { loaded?: boolean; fenced?: boolean; isAir?: boolean; name?: string; isFullBlock?: boolean; isSolidFloor?: boolean; isIce?: boolean; isHazard?: boolean; isWater?: boolean; isFalling?: boolean };
    isWriteFenced?(p: unknown): boolean;
    describe(name: string): unknown;
    withChanges(c: Map<string, unknown>): unknown;
  };
  spec: { mode: string; allowBridge?: boolean; maxPlace: number };
  bridgeSupply?: BridgeStackOption[];
  allowed(action: string, p: unknown, empty?: boolean): boolean;
  denied?(reason: string, p: unknown): void;
  entities?: { occupies?(a: unknown, b?: unknown): boolean };
  goal?: { match?(p: unknown, t: unknown): { count: number }; isEnd?(p: unknown, t: unknown): boolean };
  placeConfirmTailMs?: number;
}

// Shared whole-crossing proof: call with a planning snapshot or a fresh live
// view. A hypothetical material enters only the local overlay, never bot.world.
function provePrecheck(moves: BridgeMoves, m: BridgeMacro, budget: number) {
  const {terrain:t}=moves, {from,dx,dz,cells,stage}=m;
  if (moves.spec.mode!=='wilderness' || moves.spec.allowBridge===false || !cells.length ||
      cells.length>Math.min(BRIDGE_SEG_CAP,budget,moves.spec.maxPlace) ||
      !dryStand(t,from)) return false;
  for (const p of cells) {
    const b=t.at(p);
    if (b.fenced || t.isWriteFenced?.(p)) { moves.denied?.('write_fence',p); return false; }
    if (!air(b)) return false;
  }
  const base=offset(from,dx,-1,dz);
  if (stage==='cap' && (t.at(base).name!==m.material || !bank(t.at(base)))) return false;
  if (stage==='side' && !cells.filter((p)=>p.y===base.y).every((p)=>bridgeableGap(t,p))) return false;
  if (!cells.every((p)=>moves.allowed('place',p,true))) return false;
  return true;
}

function proveGeometry(moves: BridgeMoves, m: BridgeMacro, budget: number, block: unknown) {
  if (!provePrecheck(moves,m,budget) || !bank(block)) return false;
  const {terrain:t}=moves, {from,dx,dz,cells,outlet,top}=m;
  const stair=m.primitive==='StairBridge', base=offset(from,dx,-1,dz);
  const changes=new Map<string, unknown>();
  let predicted: unknown=t, previous=from;
  for (const pos of cells) {
    const cap=stair && pos.y===from.y, support=cap?base:offset(pos,-dx,0,-dz);
    const next=stand(offset(pos,0,1,0));
    const entry=cap?from:previous;
    if (occupies(moves,next,entry)) return false;
    if (cap) {
      const g=new WorldGeometry(predicted);
      if (!g.hit('place',{feet:center(from),width:.6,height:1.8,eyeHeight:1.27},pos,
        {allowSupport:(_p: unknown,q: unknown)=>same(q,base)})) return false;
    } else {
      const ledge=offset(support,.5+.54*dx,1,.5+.54*dz);
      if (!edgeBrake(predicted,{dx,dz,support,cells:[pos]},{
        position:ledge,velocity:{x:0,y:-.0784,z:0},width:.6,height:1.8,onGround:true
      }).ready) return false;
    }
    changes.set(key(pos),block);predicted=t.withChanges(changes);
    if (!dryStand(predicted,next) || !dryReach(predicted,entry,next) || !dryReach(predicted,next,entry)) return false;
    previous=next;
  }
  const maxDrop=Math.max(1,(moves.spec as any).maxDropDown??1);
  const outOk=same(top,outlet)
    ? (m.bridgehead || goalAt(moves,top,predicted))
    : (outletStand(predicted,outlet) && dryReach(predicted,top,outlet,maxDrop) &&
       ((outlet as any).y < top.y || dryReach(predicted,outlet,top,1)) && !occupies(moves,outlet,top));
  if (!outOk) return false;
  return true;
}

function prove(moves: BridgeMoves, m: BridgeMacro, budget: number, preferred?: BridgeStackOption): ProvedBridgeMacro | null {
  if (!provePrecheck(moves,m,budget)) return null;
  const options: BridgeStackOption[]=(moves.bridgeSupply??[]).filter((s)=>s.count>=m.cells.length && (!m.material || s.material===m.material));
  const stack=preferred ? options.find((s)=>s.slot===preferred.slot) :
    options.find((s)=>s.held)??options.find((s)=>s.slot>=36)??options[0];
  if (!stack) { moves.denied?.('missing_scaffold',m.top);return null; }
  const block=moves.terrain.describe(stack.material);
  if (!proveGeometry(moves,m,budget,block)) return null;
  return {...m,...price(moves,m,stack),material:stack.material,slot:stack.slot};
}

export const checkBridge=(moves: any,macro: any,remaining: any)=>prove(moves,macro,remaining);
export function stairCap(moves: any,baseMacro: any,remaining: any) {
  if (baseMacro.primitive!=='StairBridge' || baseMacro.stage!=='side' || baseMacro.cells.length!==2) return null;
  const [base,cap]=baseMacro.cells;
  return prove(moves,{...baseMacro,stage:'cap',cells:[cap],support:base,
    supportFace:{x:0,y:1,z:0},to:baseMacro.top},remaining);
}

// The dual receipt has settled. Re-read its support and the rest of the
// route *before* releasing the brake; a bank may have vanished in flight.
export function bridgeAfterReceipt(moves: any,m: any,remaining: any) {
  const t=moves.terrain, [placed,...rest]=m.cells;
  if (t.at(placed).name!==m.material || !bank(t.at(placed))) return false;
  if (m.primitive==='StairBridge' && m.stage==='side') return !!stairCap(moves,m,remaining);
  const from=stand(offset(placed,0,1,0));
  if (!dryStand(t,from) || !dryReach(t,m.from,from) || occupies(moves,from,m.from)) return false;
  if (rest.length) return !!prove(moves,{...m,from,support:placed,cells:rest,
    to:stand(offset(rest[0],0,1,0))},remaining);
  const maxDrop=Math.max(1,moves.spec?.maxDropDown??1);
  return same(m.top,m.outlet)
    ? (dryStand(t,m.outlet) && (m.bridgehead || goalAt(moves,m.top,t)))
    : (outletStand(t,m.outlet) && dryReach(t,m.top,m.outlet,maxDrop) &&
       (m.outlet.y < m.top.y || dryReach(t,m.outlet,m.top,1)) && !occupies(moves,m.outlet,m.top));
}

function* proveForEachStack(moves: BridgeMoves, m: BridgeMacro, budget: number, cooperative: boolean) {
  const options: BridgeStackOption[]=(moves.bridgeSupply??[]).filter((s)=>s.count>=m.cells.length && (!m.material || s.material===m.material));
  if (!options.length) {
    if (provePrecheck(moves,m,budget)) moves.denied?.('missing_scaffold',m.top);
    if (cooperative) yield null;
    return;
  }
  if (m.stage==='cap') {
    for (const stack of options) {
      const proved=prove(moves,m,budget,stack);
      if (proved || cooperative) yield proved;
    }
    return;
  }
  const t=moves.terrain;
  const validStacks: Array<{stack: BridgeStackOption; block: unknown}>=[];
  for (const stack of options) {
    const block=t.describe(stack.material);
    if (bank(block)) validStacks.push({stack,block});
  }
  if (!validStacks.length || !proveGeometry(moves,m,budget,validStacks[0].block)) {
    if (cooperative) {
      for (let i=0;i<options.length;i++) yield null;
    }
    return;
  }
  for (const {stack} of validStacks) {
    yield {...m,...price(moves,m,stack),material:stack.material,slot:stack.slot};
  }
  if (cooperative && validStacks.length<options.length) {
    for (let i=validStacks.length;i<options.length;i++) yield null;
  }
}

export function* bridgeCandidates(moves: any,from: any,canOutlet: (p: any) => boolean = ()=>true,{cooperative=false}: Record<string, any>={}) {
  const {terrain:t,spec}=moves;
  const budget=Math.min(BRIDGE_SEG_CAP,from.remainingBlocks,spec.maxPlace);
  if (spec.mode!=='wilderness' || spec.allowBridge===false || !budget || from.medium!=='ground' ||
      !Number.isFinite(from.y) || !dryStand(t,from)) return;
  const p=stand({x:from.x,y:from.y,z:from.z}), support=offset(p,0,-1,0);
  for (const [dx,dz] of dirs) {
    const base=offset(support,dx,0,dz);
    if (!bridgeableGap(t,base)) continue;
    const common={from:p,dx,dz,support,supportFace:{x:dx,y:0,z:dz},stage:'side'};
    const cells=[];
    let reachedOutlet=false;
    const maxDrop=Math.min(3,Math.max(0,spec.maxDropDown??1));
    const bankDys=[0,1,...Array.from({length:maxDrop},(_,k)=>-(k+1))];
    for (let i=1;i<=budget;i++) {
      const pos=offset(support,i*dx,0,i*dz);
      if (i>1 && !bridgeableGap(t,pos)) break;
      cells.push(pos);
      const top=stand(offset(pos,0,1,0));
      let outlet=goalOnNewGround(moves,top,cells)?top:null;
      if (!outlet) {
        for (const dy of bankDys) {
          const probe={x:top.x+dx,y:top.y+dy,z:top.z+dz};
          const sy=t.surfaceAt(probe);
          if (sy===null) continue;
          const cand=stand({x:probe.x,y:sy,z:probe.z});
          if (outletStand(t,cand) && cand.y-top.y<=1.25 && top.y-cand.y<=maxDrop) {
            outlet=cand;
            break;
          }
        }
      }
      if (outlet && canOutlet(outlet)) {
        yield* proveForEachStack(moves,{...common,primitive:'BridgeAcross',cells:[...cells],top,outlet,
          to:stand(offset(base,0,1,0))},budget,cooperative);
      }
      if (outlet) { reachedOutlet=true; break; }
    }
    if (!reachedOutlet && cells.length>=Math.min(BRIDGE_SEG_CAP,budget) && cells.length>=2) {
      const top=stand(offset(cells.at(-1),0,1,0));
      const beyondPos=offset(support,(cells.length+1)*dx,0,(cells.length+1)*dz);
      if (bridgeableGap(t,beyondPos) && canOutlet(top)) {
        yield* proveForEachStack(moves,{...common,primitive:'BridgeAcross',cells:[...cells],top,outlet:top,
          bridgehead:true,to:stand(offset(base,0,1,0))},budget,cooperative);
      }
    }
    const cap=offset(base,0,1,0), top=stand(offset(cap,0,1,0));
    if (budget<2 || !air(t.at(cap)) || !clearStandCell(t.at(top))) continue;
    const outlets=goalOnNewGround(moves,top,[base,cap])?[top]:[0,1].map(h=>stand(offset(top,dx,h,dz)));
    for (const outlet of outlets) {
      if ((!same(top,outlet) && !outletStand(t,outlet)) || !canOutlet(outlet)) continue;
      yield* proveForEachStack(moves,{...common,primitive:'StairBridge',cells:[base,cap],top,outlet,to:p},budget,cooperative);
    }
  }
}
