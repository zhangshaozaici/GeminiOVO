import { distance, key } from './terrain.js';
import { RegionGraph } from './region-graph.js';
import { MiningCache } from './mining-cache.js';

const MAX_PENDING_DOORS = 64;

const atState=(terrain: any,pos: any)=>{
  const b=terrain.at(pos);
  return b.stateId ?? b.name;
};

// Provisional legs may not repeat a previously traversed corridor in either
// direction. A new confirmed change in that corridor makes it a new exit.
export class JourneyExits {
  changed: any;
  edges: Map<string, any>;
  constructor(changed: any) { this.changed=changed;this.edges=new Map(); }
  id(from: any,to: any,goal: any) {
    return [goal,...[from,to].map(p=>`${key(p)}:${p.medium??'ground'}`).sort()].join('|');
  }
  remember(from: any,to: any,goal: any,seq: any,bounds: any) {
    this.edges.set(this.id(from,to,goal),{seq,bounds});
  }
  has(from: any,to: any,goal: any) {
    const last=this.edges.get(this.id(from,to,goal));
    return last!==undefined && !this.changed(last.seq,last.bounds);
  }
  edited(pos: any) {
    for (const [id,{bounds}] of this.edges) {
      if (['x','y','z'].every((axis,i)=>pos[axis]>=bounds[i] && pos[axis]<=bounds[i+3])) this.edges.delete(id);
    }
  }
}

export class TripMemory {
  capacity: number;
  edges: Map<string, any>;
  pendingDoors: Map<string, any>;
  placeConfirmSamples: number[];
  regions: RegionGraph;
  miningCache: MiningCache;
  epoch: any;
  dimension: any;
  constructor({capacity=256}: Record<string, any>={}) {
    this.capacity=capacity;
    this.edges=new Map();this.pendingDoors=new Map();this.placeConfirmSamples=[];
    this.regions=new RegionGraph();
    this.miningCache=new MiningCache();
  }
  scope(epoch: any,dimension: any) {
    if (epoch!==this.epoch || dimension!==this.dimension) {
      this.edges.clear();this.pendingDoors.clear();this.placeConfirmSamples.length=0;
      this.regions.clear();
      this.miningCache.clear();
    }
    Object.assign(this,{epoch,dimension});
  }
  invalidateMiningCache() { this.miningCache.clear(); }
  id(from: any,to: any,goalKey='') { return `${goalKey}|${key(from)}:${from.medium??'ground'}>${key(to)}:${to.medium??'ground'}`; }
  remember(from: any,to: any,revision: any,bounds=to.parkour?.bounds,goalKey='',terrain: any=null) {
    const k=this.id(from,to,goalKey); this.edges.delete(k);
    if (this.edges.size>=this.capacity) this.edges.delete(this.edges.keys().next().value!);
    const states=new Map();
    if (bounds && terrain) for (let x=bounds[0];x<=bounds[3];x++)
      for (let y=bounds[1];y<=bounds[4];y++) for (let z=bounds[2];z<=bounds[5];z++) {
        const p={x,y,z};
        states.set(key(p),atState(terrain,p));
      }
    this.edges.set(k,{from,to,revision,bounds,states});
  }
  has(from: any,to: any,revision: any,goalKey='',terrain: any=null) {
    if (!this.edges.size) return false;
    const id=this.id(from,to,goalKey), failed=this.edges.get(id);
    if (!failed || failed.revision!==revision) return false;
    if (terrain) for (const [k,state] of failed.states) {
      const [x,y,z]=k.split(',').map(Number);
      if (atState(terrain,{x,y,z})!==state) return false;
    }
    return true;
  }
  markDoor(pos: any,name: any) {
    const k = key(pos);
    if (this.pendingDoors.has(k)) this.pendingDoors.delete(k);
    else if (this.pendingDoors.size >= MAX_PENDING_DOORS) {
      const oldest = this.pendingDoors.keys().next().value;
      if (oldest !== undefined) this.pendingDoors.delete(oldest);
    }
    this.pendingDoors.set(k, name);
  }
  resolveDoor(pos: any) { this.pendingDoors.delete(key(pos)); }
  recordPlaceConfirm(ms: any) {
    this.placeConfirmSamples.push(ms);
    if (this.placeConfirmSamples.length>32) this.placeConfirmSamples.shift();
  }
  get placeConfirmTailMs() {
    return [...this.placeConfirmSamples].sort((a,b)=>a-b)[Math.ceil(.95*this.placeConfirmSamples.length)-1];
  }
  serverBlock({epoch,pos,stateId,properties,dimension=this.dimension}: Record<string, any>) {
    if (epoch!==this.epoch || dimension!==this.dimension) return;
    if (properties?.open===true) this.resolveDoor(pos);
    this.regions.invalidate(pos);
    for (const [k,{from,to,bounds,states}] of this.edges) {
      if (['x','y','z'].every((axis,i)=>pos[axis]>=(bounds?.[i]??Math.min(from[axis],to[axis])-1) &&
          pos[axis]<=(bounds?.[i+3]??Math.max(from[axis],to[axis])+2)) &&
          (stateId===undefined || states?.get(key(pos))!==stateId))
        this.edges.delete(k);
    }
  }
}

export class StuckWatchdog {
  now!: () => number;
  windowMs!: number;
  stallThreshold!: number;
  epsilon!: number;
  onStall: any;
  pendingWrite: any;
  start!: number | null;
  stalls!: number;
  pulled!: boolean;
  anchor: any;
  stalledSince!: number;
  constructor({now=()=>performance.now(),windowMs=500,stallThreshold=3,epsilon=.08,onStall,pendingWrite}: Record<string, any>={}) {
    Object.assign(this,{now,windowMs,stallThreshold,epsilon,onStall,pendingWrite}); this.pause();
  }
  pause() { this.start=null; this.stalls=0; this.pulled=false; }
  pullback() { if (this.start!==null) this.pulled=true; }
  sample(pos: any,movingIntent: any,waypoint: any) {
    if (movingIntent!==true || this.pendingWrite?.()) { this.pause(); return false; }
    const now=this.now();
    const remaining=waypoint && distance(pos,waypoint);
    if (this.start===null) { this.start=now; this.anchor={...pos}; return false; }
    const windows=Math.floor((now-this.start)/this.windowMs);
    if (!windows) return false;
    // Compare both samples to the current target; switching waypoints isn't
    // displacement. A real ascent/descent toward its level also counts.
    const progress=waypoint ? Math.max(distance(this.anchor,waypoint)-remaining,
      Math.abs(this.anchor.y-waypoint.y)-Math.abs(pos.y-waypoint.y)) : distance(pos,this.anchor);
    const before=this.stalls;
    this.stalls=this.pulled || progress<this.epsilon ? before+windows : 0;
    if (!before) this.stalledSince=this.start;
    this.start=this.stalls ? this.start+windows*this.windowMs : now;
    this.anchor={...pos}; this.pulled=false;
    if (before<this.stallThreshold && this.stalls>=this.stallThreshold) this.onStall?.(now-this.stalledSince);
    return this.stalls>=this.stallThreshold;
  }
}

/**
 * Unified fast stall detector (350-500ms trigger window) for ground, water,
 * travel, and recenter movement loops, sharing StuckWatchdog's implementation.
 */
export class StallDetector extends StuckWatchdog {
  constructor(opts: Record<string, any>={}) {
    super({ windowMs: 200, stallThreshold: 2, ...opts });
  }
}

/**
 * Macro-level oscillation & stagnation detector across replanning rounds.
 * Detects ping-pong (A->B->A->B), 3-cycles (A->B->C->A->B->C), and stagnant revisits
 * without net heuristic improvement or confirmed world edits.
 */
export class GlobalOscillationWatchdog {
  maxStagnantRounds: number;
  minHImprovement: number;
  windowSize: number;
  bestH!: number;
  lastEdits!: number;
  stagnantRounds!: number;
  recentKeys!: string[];
  visitCounts!: Map<string, number>;
  constructor({ maxStagnantRounds = 4, minHImprovement = 0.1, windowSize = 12 }: Record<string, any> = {}) {
    this.maxStagnantRounds = Math.max(2, maxStagnantRounds);
    this.minHImprovement = minHImprovement;
    this.windowSize = Math.max(6, windowSize);
    this.reset();
  }
  reset() {
    this.bestH = Infinity;
    this.lastEdits = 0;
    this.stagnantRounds = 0;
    this.recentKeys = [];
    this.visitCounts = new Map();
  }
  record(stance: any, h: any, editCount = 0) {
    if (!stance) return { oscillating: false, reason: null, stagnantRounds: this.stagnantRounds, bestH: this.bestH };
    const k = `${Math.floor(stance.x)},${Math.floor(stance.y)},${Math.floor(stance.z)}:${stance.medium ?? 'ground'}`;
    const improvedH = Number.isFinite(h) && h < this.bestH - this.minHImprovement;
    const edited = editCount > this.lastEdits;
    if (improvedH || edited) {
      if (Number.isFinite(h) && h < this.bestH) this.bestH = h;
      this.lastEdits = Math.max(this.lastEdits, editCount);
      this.stagnantRounds = 0;
    } else {
      this.stagnantRounds++;
    }
    this.recentKeys.push(k);
    if (this.recentKeys.length > this.windowSize) this.recentKeys.shift();
    const visits = (this.visitCounts.get(k) ?? 0) + 1;
    this.visitCounts.set(k, visits);

    const n = this.recentKeys.length;
    const cycle2 = n >= 4 &&
      this.recentKeys[n - 1] === this.recentKeys[n - 3] &&
      this.recentKeys[n - 2] === this.recentKeys[n - 4] &&
      this.recentKeys[n - 1] !== this.recentKeys[n - 2];
    const cycle3 = n >= 6 &&
      this.recentKeys[n - 1] === this.recentKeys[n - 4] &&
      this.recentKeys[n - 2] === this.recentKeys[n - 5] &&
      this.recentKeys[n - 3] === this.recentKeys[n - 6] &&
      (this.recentKeys[n - 1] !== this.recentKeys[n - 2] || this.recentKeys[n - 2] !== this.recentKeys[n - 3]);

    if ((cycle2 || cycle3) && this.stagnantRounds >= 2) {
      return {
        oscillating: true,
        reason: cycle2 ? 'ping_pong' : 'cycle_3',
        stagnantRounds: this.stagnantRounds,
        bestH: this.bestH,
      };
    }
    if (this.stagnantRounds >= this.maxStagnantRounds && visits >= 3) {
      return {
        oscillating: true,
        reason: 'stagnant_revisit',
        stagnantRounds: this.stagnantRounds,
        bestH: this.bestH,
      };
    }
    return { oscillating: false, reason: null, stagnantRounds: this.stagnantRounds, bestH: this.bestH };
  }
}
