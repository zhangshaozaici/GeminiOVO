import { key } from './terrain.js';

const section=(p: any)=>`${Math.floor(p.x/16)},${Math.floor(p.z/16)}`;
const vertex=(p: any)=>key(p)+':'+(p.medium??'ground');
function root(node: any) {
  while (node.parent) node=node.parent;
  return node;
}
const portalKind=(from: any,to: any)=>to.foothold || to.toPlace?.length || to.toBreak?.length ? 'engineered'
  : to.parkour ? 'gap'
  : from.medium==='water' && to.medium!=='water' ? 'landing'
  : from.medium!=='water' && to.medium==='water' ? 'entry'
  : to.toUse?.length || from.medium==='climb' || to.medium==='climb' ? 'opening'
  : to.y<from.y-.6 ? 'ledge' : to.y!==from.y ? 'ramp' : 'seam';

// Sample existing transition geometry; never scan unloaded columns or create
// a competing collision model. Each column can contribute multiple vertices.
export class RegionGraph {
  sections: Map<string, Map<string, any>>;
  constructor() { this.sections=new Map(); }
  clear() { this.sections.clear(); }
  invalidate(pos: any) {
    // Portal sweeps can depend on a support or brake cell across the seam.
    for (const dx of [-1,0,1]) for (const dz of [-1,0,1])
      this.sections.delete(section({x:pos.x+dx,z:pos.z+dz}));
  }
  node(p: any,create=false) {
    const tile=section(p), id=vertex(p);
    let nodes=this.sections.get(tile);
    if (!nodes && create) {
      if (this.sections.size>=32) this.sections.delete(this.sections.keys().next().value!);
      this.sections.set(tile,nodes=new Map());
    }
    if (!nodes) return null;
    let n=nodes.get(id);
    if (!n && create) nodes.set(id,n={pos:p,nodes,exits:new Map()});
    return n;
  }
  observe(from: any,edge: any) {
    const to={x:edge.x,y:edge.y,z:edge.z,medium:edge.medium??'ground'};
    const a=this.node(from,true), b=this.node(to,true);
    const kind=portalKind(from,edge), ra=root(a), rb=root(b);
    if (ra===rb) return;
    if (kind==='seam' && a.nodes===b.nodes && from.medium===to.medium) {
      // Flat same-medium steps in a column patch are reversible.
      const large=ra.exits.size>=rb.exits.size ? ra : rb, small=large===ra ? rb : ra;
      small.parent=large;
      for (const [id,portal] of small.exits) large.exits.set(id,portal);
      small.exits.clear();
    } else {
      ra.exits.set(vertex(from)+'>'+vertex(to),{a,b,kind});
    }
  }
  // A missed or partially rebuilt portal says nothing about reachability.
  hint(start: any,target: any,now: any,deadline: any) {
    const a=this.node(start), b=this.node(target);
    if (!a || !b) return null;
    const first=root(a), end=root(b);
    if (first===end) return null;
    const queue=[{patch:first,portal:null}], seen=new Set([first]);
    for (let i=0;i<queue.length;i++) {
      for (const exit of queue[i].patch.exits.values()) {
        if (now()>=deadline) return null;
        if (this.node(exit.a.pos)!==exit.a || this.node(exit.b.pos)!==exit.b) continue;
        const next=root(exit.b);
        if (seen.has(next)) continue;
        const portal=queue[i].portal??exit;
        if (next===end) return {from:portal.a.pos,to:portal.b.pos,kind:portal.kind};
        seen.add(next);queue.push({patch:next,portal});
      }
    }
    return null;
  }
}
