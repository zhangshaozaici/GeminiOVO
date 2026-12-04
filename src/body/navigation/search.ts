import { canEnterStanceBucket, pruneStanceBucket } from './stance-graph.js';

// Values carry stable keys; replacing a value never scans the heap.
export class IndexedMinHeap {
  compare: (a: any, b: any) => number;
  items: any[];
  indices: Map<any, number>;
  constructor(compare=(a: any,b: any)=>a.priority-b.priority) {
    this.compare=compare;
    this.items=[];
    this.indices=new Map();
  }
  get size() { return this.items.length; }
  peek() { return this.items[0]; }
  swap(i: any,j: any) {
    const a=this.items[i], b=this.items[j];
    this.items[i]=b; this.items[j]=a;
    this.indices.set(a.key,j); this.indices.set(b.key,i);
  }
  up(i: any) {
    while (i>0) {
      const p=(i-1)>>1;
      if (this.compare(this.items[i],this.items[p])>=0) break;
      this.swap(i,p); i=p;
    }
  }
  down(i: any) {
    for (;;) {
      const left=i*2+1, right=left+1;
      if (left>=this.size) return;
      const child=right<this.size && this.compare(this.items[right],this.items[left])<0 ? right : left;
      if (this.compare(this.items[i],this.items[child])<=0) return;
      this.swap(i,child); i=child;
    }
  }
  set(value: any) {
    const i=this.indices.get(value.key);
    if (i===undefined) {
      this.indices.set(value.key,this.size);
      this.items.push(value); this.up(this.size-1);
    } else {
      const before=this.items[i];
      this.items[i]=value;
      if (this.compare(value,before)<0) this.up(i);
      else this.down(i);
    }
  }
  pop() {
    if (!this.size) return undefined;
    const first=this.items[0], last=this.items.pop();
    this.indices.delete(first.key);
    if (this.size) {
      this.items[0]=last; this.indices.set(last.key,0); this.down(0);
    }
    return first;
  }
  delete(key: any) {
    const i=this.indices.get(key);
    if (i===undefined) return;
    this.indices.delete(key);
    const last=this.items.pop();
    if (i===this.items.length) return;
    this.items[i]=last;this.indices.set(last.key,i);
    if (i && this.compare(last,this.items[(i-1)>>1])<0) this.up(i);
    else this.down(i);
  }
}

export function searchPath(node: any) {
  const path=[];
  for (;node?.parent;node=node.parent) path.push(node.data);
  return path.reverse().flatMap(edge=>edge.sequence??[edge]);
}

// next() processes one label or one neighbor. Voxel generators may also yield
// null between geometry checks, so the caller can yield even inside an expansion.
export class AStar {
  neighbors: any;
  heuristic!: (data: any) => number;
  key!: (data: any) => any;
  dominates: any;
  maxBucket!: number;
  tieBreak: any;
  onEvict?: (key: any) => void;
  open: IndexedMinHeap;
  best: Map<any, any>;
  closed: Map<any, any>;
  expanded: number;
  reopened: number;
  order: number;
  offered: number;
  admitted: number;
  evicted: number;
  buckets!: Map<any, Set<any>>;
  active: any;
  edges: any;
  constructor({start,neighbors,heuristic=(_data?: any)=>0,key=(data: any)=>data.hash,dominates,maxBucket=4,tieBreak,onEvict}: Record<string, any>) {
    Object.assign(this,{neighbors,heuristic,key,dominates,maxBucket,tieBreak,onEvict});
    this.open=new IndexedMinHeap((a,b)=>a.f-b.f || a.edits-b.edits || a.guide-b.guide || a.h-b.h || a.order-b.order);
    this.best=new Map(); this.closed=new Map(); this.expanded=0; this.reopened=0; this.order=0;
    this.offered=0; this.admitted=0; this.evicted=0;
    if (dominates) this.buckets=new Map();
    this.offer(start,0,null);
  }
  offer(data: any,g: any,parent: any) {
    this.offered++;
    const bucketKey=this.key(data), prior=this.best.get(bucketKey);
    const edits=data.changes?.size??0;
    let bucket;
    if (this.dominates) {
      bucket=this.buckets.get(bucketKey);
      if (bucket) {
        let dominatesAny=false;
        for (const n of bucket) {
          if (n.g<=g && this.dominates(n.data,data)) return;
          if (g<=n.g && this.dominates(data,n.data)) dominatesAny=true;
        }
        if (!dominatesAny && this.maxBucket>0 && !canEnterStanceBucket(bucket,data,g,this.dominates,this.maxBucket)) return;
      }
    } else if (prior && g>=prior.g) return;
    const h=this.heuristic(data);
    if (!Number.isFinite(h) || h<0) throw new RangeError('Expected a finite, nonnegative heuristic');
    const order=++this.order, key=this.dominates?order:bucketKey;
    const label={key,data,g,h,f:g+h,parent,order,edits,guide:this.tieBreak?.(data)??0};
    if (this.dominates) {
      if (!bucket) { bucket=new Set();this.buckets.set(bucketKey,bucket); }
      for (const n of bucket) if (g<=n.g && this.dominates(data,n.data)) {
        bucket.delete(n);this.best.delete(n.key);this.open.delete(n.key);
        if (this.closed.delete(n.key)) this.reopened++;
        this.evicted++;
        this.onEvict?.(n.key);
      }
      bucket.add(label);
    } else if (this.closed.delete(key)) this.reopened++;
    this.best.set(key,label); this.open.set(label);
    this.admitted++;
    if (this.dominates && this.maxBucket>0 && bucket!.size>this.maxBucket) {
      if (!pruneStanceBucket(this,bucketKey,label,this.maxBucket)) return undefined;
    }
    return label;
  }
  next() {
    if (this.active) {
      const {done,value:edge}=this.edges.next();
      if (done) this.active=null;
      else {
        let offered;
        if (edge) {
          if (!Number.isFinite(edge.cost) || edge.cost<0) throw new RangeError('Expected a finite, nonnegative edge cost');
          const g=this.active.g+edge.cost;
          if (Number.isFinite(g)) offered=this.offer(edge,g,this.active);
        }
        return {status:'working',offered};
      }
    }
    const node=this.open.pop();
    if (!node) return {status:'exhausted'};
    this.active=node;
    this.edges=this.neighbors(node.data)[Symbol.iterator]();
    this.closed.set(node.key,node); this.expanded++;
    return {status:'expanded',node};
  }
}
