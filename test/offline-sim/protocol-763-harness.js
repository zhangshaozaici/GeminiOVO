import { once } from 'node:events';
import { createHook } from 'node:async_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import protocol from 'minecraft-protocol';
import chunkFactory from 'prismarine-chunk';
import minecraftData from 'minecraft-data';
import vec3 from 'vec3';
import { MineflayerAdapter, createMineflayerDriver } from '../../dist/body/index.js';
import { DaemonCore } from '../../dist/daemon/index.js';
import { OwnerRegistry } from '../../dist/policy/index.js';
import { ScriptRunner } from '../../dist/runner/index.js';

export const VERSION = '1.20.1';
export const OWNER = 'ZSHqwert';
export const data = minecraftData(VERSION);
const Chunk = chunkFactory(VERSION);
const { Vec3 } = vec3;
const faces = [[0,-1,0],[0,1,0],[0,0,-1],[0,0,1],[-1,0,0],[1,0,0]];
const zeroVelocity = { x: 0, y: 0, z: 0 };
const eyeHeight = 1.62;
const p = (x, y, z) => ({ x, y, z });
const cellKey = ({ x, y, z }) => `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
const pos = ({ x, y, z }) => ({ x, y, z });
const distance = (a,b) => Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z);
const uuid = id => `10000000-0000-4000-8000-${id.toString(16).padStart(12, '0')}`;
const item = (name, count = 1) => ({ name, count });
const wireItem = i => i ? { present: true, itemId: data.itemsByName[i.name].id, itemCount: i.count } : { present: false };
const sameItem = (a, b) => a?.name === b?.name && a?.count === b?.count;
const stackLimit = i => data.itemsByName[i.name].stackSize;
const recipes = [
  ['oak_planks', 4, [['oak_log']]],
  ['stick', 4, [['oak_planks'], ['oak_planks']]],
  ['crafting_table', 1, [['oak_planks','oak_planks'], ['oak_planks','oak_planks']]],
  ['stone_hoe', 1, [['cobblestone','cobblestone'], [null,'stick'], [null,'stick']]],
  ['stone_hoe', 1, [['cobblestone','cobblestone'], ['stick',null], ['stick',null]]],
];

export async function until(check, label, ms = 4000) {
  const end = performance.now() + ms;
  do {
    const value = check();
    if (value) return value;
    await sleep(5);
  } while (performance.now() < end);
  assert.fail(`Timed out: ${label}`);
}

// Independent fixture oracle. It never reads the bot's state/ledger or trusts changedSlots.
// This models the listed actions only; it is not a vanilla server or a second client planner.
export class ProtocolWorld {
  constructor({ spawn = p(.5,64,.5), floor = 63, columns = [-1,1,-1,1], inventory = {}, ticking = true } = {}) {
    assert.equal(data.version.version, 763);
    this.spawn = spawn;
    this.pose = pos(spawn);
    this.floor = floor;
    this.columns = new Map();
    this.bounds = columns;
    this.slots = Array(46).fill(null);
    this.grid = Array(5).fill(null);
    this.containers = new Map();
    this.window = null;
    this.cursor = null;
    this.hotbar = 0;
    this.windowId = 0;
    this.windowRevision = 0;
    this.air = 300;
    this.health = 20;
    this.life = 0;
    this.clockTicks = 0;
    this.nextEntity = 100;
    this.teleportId = 0;
    this.entities = new Map();
    this.loot = new Map();
    this.omitBreakReceipt = new Set();
    this.trace = [];
    this.path = [];
    this.errors = [];
    this.ticking = ticking;
    Object.entries(inventory).forEach(([name, count], index) => { this.slots[9 + index] = item(name, count); });
    const [x0,x1,z0,z1] = this.bounds;
    for (let x=x0; x<=x1; x++) for (let z=z0; z<=z1; z++) this.column(x,z);
  }

  column(x,z) {
    const key = `${x},${z}`;
    if (!this.columns.has(key)) {
      const chunk = new Chunk();
      for (let dx=0; dx<16; dx++) for (let dz=0; dz<16; dz++) {
        chunk.setBlockStateId(new Vec3(dx,this.floor,dz),data.blocksByName.grass_block.defaultState);
      }
      this.columns.set(key, { x,z,chunk });
    }
    return this.columns.get(key).chunk;
  }

  stateAt(at) {
    const chunk = this.columns.get(`${Math.floor(at.x/16)},${Math.floor(at.z/16)}`)?.chunk;
    return chunk?.getBlockStateId(new Vec3(Math.floor(at.x)&15,Math.floor(at.y),Math.floor(at.z)&15));
  }

  block(at) { return data.blocksByStateId[this.stateAt(at)]?.name; }

  setBlock(at, name, state = data.blocksByName[name]?.defaultState, broadcast = true) {
    assert.equal(data.blocksByStateId[state]?.name, name, `Invalid block state for ${name}`);
    this.column(Math.floor(at.x/16),Math.floor(at.z/16))
      .setBlockStateId(new Vec3(Math.floor(at.x)&15,Math.floor(at.y),Math.floor(at.z)&15),state);
    if (broadcast) this.send('block_change',{ location: pos(at), type: state });
  }

  setWheat(at,age) { this.setBlock(at,'wheat',data.blocksByName.wheat.minStateId+age); }
  count(name) { return this.slots.slice(9,46).reduce((n,s)=>n+(s?.name===name ? s.count : 0),0); }
  counts() { return Object.fromEntries([...new Set(this.slots.slice(9).flatMap(s=>s ? [s.name] : []))].map(n=>[n,this.count(n)])); }
  eye(at = this.pose) { return p(at.x,at.y+eyeHeight,at.z); }

  submerged(at = this.pose) {
    const eye = this.eye(at);
    if (this.block(eye) !== 'water') return false;
    return this.block(p(eye.x,Math.floor(eye.y)+1,eye.z)) === 'water' || eye.y % 1 < 8/9;
  }

  send(name, packet) {
    if (!this.client) return;
    if (['position','respawn','update_health','block_change','entity_metadata','collect','set_slot','window_items'].includes(name)) {
      this.trace.push({ dir:'in', name, tick:this.clockTicks, life:this.life, ...packet });
    }
    this.client.write(name,packet);
  }

  async listen() {
    this.server = protocol.createServer({ version:VERSION, 'online-mode':false, encryption:false, host:'127.0.0.1', port:0 });
    await once(this.server,'listening');
    this.endpoint = { host:'127.0.0.1', port:this.server.socketServer.address().port };
    this.server.on('error',err=>this.errors.push(err));
    this.server.on('playerJoin',client=>this.join(client));
    if (this.ticking) this.startTicks();
    return this;
  }

  join(client) {
    this.client = client;
    this.selfId = client.id;
    client.socket.setNoDelay(true);
    client.on('error',err=>this.errors.push(err));
    client.on('packet',(packet,{ name })=>{
      if (['block_dig','block_place','use_item','use_entity','window_click','held_item_slot','close_window','chat_message','client_command'].includes(name)) {
        this.trace.push({ dir:'out', name, tick:this.clockTicks, life:this.life, at:performance.now(), ...packet });
      }
      try { this.onPacket(name,packet); }
      catch (err) { this.errors.push(err); client.end(`fixture packet: ${name}: ${err.message}`); }
    });
    const login = data.loginPacket;
    client.write('login',{ ...login, entityId: this.selfId, hashedSeed:0n, isFlat:true, viewDistance:8, simulationDistance:8 });
    this.teleport(this.spawn);
    this.sendColumns();
    client.write('held_item_slot',{ slot:this.hotbar });
    this.sendWindow(0);
    this.setHealth(20);
    for (const entity of this.entities.values()) this.sendSpawn(entity);
  }

  sendColumns() {
    for (const {x,z,chunk} of this.columns.values()) {
      this.send('map_chunk',{
        x,z, heightmaps:{ type:'compound',name:'',value:{} }, chunkData:chunk.dump(), blockEntities:[], ...chunk.dumpLight(),
      });
    }
  }

  async close() {
    this.stopTicks();
    if (!this.server) return;
    const closed = once(this.server,'close');
    this.server.close();
    await closed;
    assert.deepEqual(this.errors, [], 'protocol fixture errors');
  }

  startTicks() { this.timer ??= setInterval(()=>this.advance(),50); }
  stopTicks() { clearInterval(this.timer); this.timer=null; }

  teleport(at) {
    this.pose = pos(at);
    this.send('position',{ ...this.pose, yaw:-90, pitch:0, flags:0, teleportId:++this.teleportId });
    return this.teleportId;
  }

  setAir(value, entity = this.selfId) {
    if (entity === this.selfId) this.air = value;
    this.send('entity_metadata',{ entityId:entity, metadata:[{ key:1, type:'int', value }] });
  }

  setHealth(health) {
    this.health = health;
    this.send('update_health',{ health, food:20, foodSaturation:5 });
  }

  respawn(at) {
    this.life++;
    this.air = 300; // No unsolicited self metadata: a dry player gets no air update in this trace.
    this.window = null;
    this.cursor = null;
    this.grid.fill(null);
    this.slots.fill(null);
    this.dig = null;
    this.send('respawn',{
      dimension:'minecraft:overworld', worldName:'minecraft:overworld', hashedSeed:0n, gamemode:0,
      previousGamemode:0, isDebug:false, isFlat:true, copyMetadata:false, portalCooldown:0,
    });
    this.teleport(at);
    this.sendColumns();
    this.sendWindow(0);
    this.setHealth(20);
    for (const entity of this.entities.values()) this.sendSpawn(entity);
  }

  advance(ticks = 1) {
    for (let n=0; n<ticks; n++) {
      this.clockTicks++;
      if (this.health<=0) continue;
      if (this.submerged()) {
        if (this.air>0) this.setAir(this.air-1);
        else if (this.clockTicks%20===0) this.setHealth(Math.max(0,this.health-2));
      } else if (this.air<300) this.setAir(Math.min(300,this.air+4));
      for (const e of this.entities.values()) {
        if (e.kind==='item' && this.clockTicks>=e.pickupTick && this.inPickupRange(e.at)) this.collect(e);
      }
    }
  }

  inPickupRange(at) {
    // Java expands the player's .6 × 1.8 body by (1, .5, 1) against the .25 item box.
    const dy=at.y-this.pose.y;
    return Math.abs(this.pose.x-at.x)<1.425 && Math.abs(this.pose.z-at.z)<1.425 && dy>-.75 && dy<2.3;
  }

  player(name, at) { return this.spawnEntity('player',at,{ name }); }
  mob(kind,at,extra) { return this.spawnEntity(kind,at,extra); }

  moveEntity(entity,at) {
    entity.at=pos(at);
    this.send('entity_teleport',{entityId:entity.id,...entity.at,yaw:0,pitch:0,onGround:true});
  }

  spawnEntity(kind,at,extra = {}) {
    const id = this.nextEntity++;
    const entity = { id, uuid:uuid(id), kind, at:pos(at), ...extra };
    this.entities.set(id,entity);
    this.sendSpawn(entity);
    return entity;
  }

  sendSpawn(e) {
    if (e.kind==='player') {
      this.send('player_info',{ action:{ add_player:true, update_listed:true, update_game_mode:true }, data:[{
        uuid:e.uuid, player:{ name:e.name, properties:[] }, listed:true, gamemode:0,
      }] });
      this.send('named_entity_spawn',{ entityId:e.id, playerUUID:e.uuid, ...e.at, yaw:0, pitch:0 });
    } else {
      this.send('spawn_entity',{
        entityId:e.id, objectUUID:e.uuid, type:data.entitiesByName[e.kind].id, ...e.at,
        yaw:0, pitch:0, headPitch:0, objectData:e.objectData ?? 0, velocity:e.velocity ?? zeroVelocity,
      });
      if (e.held) this.send('entity_equipment',{entityId:e.id,equipments:[{slot:0,item:wireItem(item(e.held))}]});
      if (e.kind==='item') this.send('entity_metadata',{ entityId:e.id, metadata:[{
        key:data.entitiesByName.item.metadataKeys.indexOf('item'), type:'item_stack', value:wireItem(e.stack),
      }] });
    }
  }

  drop(at, name, count=1) { return this.spawnEntity('item',at,{ stack:item(name,count), pickupTick:this.clockTicks+2 }); }

  removeEntity(e) {
    this.entities.delete(e.id);
    this.send('entity_destroy',{ entityIds:[e.id] });
  }

  collect(e) {
    let slot = this.slots.findIndex((s,i)=>i>=9 && i<=44 && s?.name===e.stack.name && s.count+e.stack.count<=stackLimit(s));
    if (slot<0) slot=this.slots.findIndex((s,i)=>i>=9 && i<=44 && !s);
    if (slot<0) return;
    this.send('collect',{ collectedEntityId:e.id, collectorEntityId:this.selfId, pickupItemCount:e.stack.count });
    this.setSlot(slot,e.stack.name,(this.slots[slot]?.count ?? 0)+e.stack.count);
    this.removeEntity(e);
  }

  chat(from, text) {
    this.send('player_chat',{
      senderUuid:from.uuid,index:this.chatIndex=(this.chatIndex ?? -1)+1,plainMessage:text,
      timestamp:BigInt(Date.now()),salt:0n,previousMessages:[],filterType:0,type:0,
      networkName:JSON.stringify({text:from.name}),
    });
  }

  setSlot(slot,name,count) {
    this.slots[slot] = count>0 ? item(name,count) : null;
    this.send('set_slot',{ windowId:0,stateId:++this.windowRevision,slot,item:wireItem(this.slots[slot]) });
  }

  windowSlots(id) {
    if (id===0) {
      const slots = this.slots.slice();
      slots.splice(0,5,...this.grid);
      return slots;
    }
    return [...this.window.items,...this.slots.slice(9,45)];
  }

  sendWindow(id) {
    this.send('window_items',{
      windowId:id,stateId:++this.windowRevision, items:this.windowSlots(id).map(wireItem),carriedItem:wireItem(this.cursor),
    });
  }

  open(kind,at) {
    const key = cellKey(at);
    if (kind==='chest' && !this.containers.has(key)) this.containers.set(key,Array(27).fill(null));
    this.window = { id:++this.windowId, kind, items:kind==='chest' ? this.containers.get(key) : Array(10).fill(null) };
    this.send('open_window',{ windowId:this.window.id, inventoryType:kind==='chest' ? 2 : 11, windowTitle:JSON.stringify({text:kind}) });
    this.sendWindow(this.window.id);
  }

  resultFor(grid, size) {
    for (const [name,count,shape] of recipes) for (let y=0;y<=size-shape.length;y++) for (let x=0;x<=size-shape[0].length;x++) {
      if (grid.slice(1).every((s,i)=>(s?.name ?? null)===(shape[Math.floor(i/size)-y]?.[(i%size)-x] ?? null))) return item(name,count);
    }
    return null;
  }

  click({ windowId,slot,mode,mouseButton }) {
    if (windowId!==0 && this.window?.id!==windowId) return;
    if (mode===5 && slot===-999) { this.sendWindow(windowId); return; } // Mineflayer's invalid-state resync.
    const before = this.windowSlots(windowId);
    if (slot<0 || slot>=before.length) return;
    const local = windowId===0 ? this.grid : this.window.items;
    const prefix = local.length;
    const craft = windowId===0 || this.window.kind==='crafting_table';
    const size = windowId===0 ? 2 : 3;
    const inv = i => windowId===0 ? i : i-prefix+9;
    const get = i => i<prefix ? local[i] : this.slots[inv(i)];
    const put = (i,j) => { if (i<prefix) local[i]=j; else this.slots[inv(i)]=j; };
    const add = (i, stack) => {
      const previous = get(i);
      if (previous && previous.name!==stack.name) return stack;
      const take = Math.min(stack.count,stackLimit(stack)-(previous?.count ?? 0));
      if (take>0) put(i,item(stack.name,(previous?.count ?? 0)+take));
      return stack.count===take ? null : item(stack.name,stack.count-take);
    };
    const consumeRecipe = () => {
      for (let i=1;i<prefix;i++) if (local[i]) local[i]=local[i].count===1 ? null : item(local[i].name,local[i].count-1);
    };
    const there = get(slot);
    if (mode===0 && craft && slot===0) {
      if (there && !this.cursor) { this.cursor=there; consumeRecipe(); }
    } else if (mode===0 && mouseButton===0) {
      if (this.cursor && there?.name===this.cursor.name) this.cursor=add(slot,this.cursor);
      else { put(slot,this.cursor); this.cursor=there; }
    } else if (mode===0 && mouseButton===1) {
      if (!this.cursor && there) {
        const take = Math.ceil(there.count/2);
        this.cursor=item(there.name,take);
        put(slot,there.count===take ? null : item(there.name,there.count-take));
      } else if (this.cursor && (!there || (there.name===this.cursor.name && there.count<stackLimit(there)))) {
        put(slot,item(this.cursor.name,(there?.count ?? 0)+1));
        this.cursor=this.cursor.count===1 ? null : item(this.cursor.name,this.cursor.count-1);
      }
    } else if (mode===2) {
      const hotSlot = mouseButton===40 ? 45 : 36+mouseButton;
      put(slot,this.slots[hotSlot]);
      this.slots[hotSlot]=there;
    } else if (mode===1 && there) {
      const start = slot<prefix ? (windowId===0 ? 9 : prefix) : 0;
      const end = slot<prefix ? (windowId===0 ? 45 : prefix+36) : (craft ? 0 : prefix);
      if (!(craft && slot===0)) {
        let rest=there;
        for (const merge of [true,false]) for (let i=start;i<end && rest;i++) if (Boolean(get(i))===merge) rest=add(i,rest);
        put(slot,rest);
      }
    } else if (mode!==1) {
      assert.fail(`Fixture does not model window click mode ${mode}`);
    }
    if (craft) local[0]=this.resultFor(local,size);
    const after = this.windowSlots(windowId);
    const stateId = ++this.windowRevision;
    for (let i=0;i<after.length;i++) if (!sameItem(before[i],after[i])) {
      this.send('set_slot',{ windowId,stateId,slot:i,item:wireItem(after[i]) });
    }
    this.send('set_slot',{ windowId:-1,stateId,slot:-1,item:wireItem(this.cursor) });
  }

  onPacket(name, q) {
    if (name==='teleport_confirm') this.lastTeleportConfirmed=q.teleportId;
    if (name==='position' || name==='position_look') {
      if (this.lastTeleportConfirmed!==this.teleportId) return;
      this.pose=pos(q);
      this.path.push({ ...this.pose, tick:this.clockTicks, submerged:this.submerged(this.pose) });
    }
    if (name==='client_command' && q.actionId==='perform_respawn' && this.health===0 && this.respawnAt) this.respawn(this.respawnAt);
    if (name==='held_item_slot') {
      this.hotbar=q.slotId;
      return;
    }
    if (name==='window_click') this.click(q);
    if (name==='close_window') {
      if (this.window?.id===q.windowId) this.window=null;
      this.cursor=null;
      this.sendWindow(0);
    }
    if (name==='block_dig') this.onDig(q);
    if (name==='block_place') this.onUse(q);
    if (name==='use_entity' && q.mouse===1) {
      const target=this.entities.get(q.target);
      if (target && target.kind!=='player' && distance(target.at,this.pose)<=3) {
        this.send('entity_status',{ entityId:target.id,entityStatus:2 });
        target.hits=(target.hits ?? 0)+1;
        if (target.hits>=3) this.removeEntity(target);
      }
    }
  }

  onDig(q) {
    if (q.status>2) return;
    this.send('acknowledge_player_digging',{ sequenceId:q.sequence });
    const key=cellKey(q.location);
    if (q.status===1) { this.dig=null; return; }
    const at=q.location, block=this.block(at);
    const center=p(at.x+.5,at.y+.5,at.z+.5);
    if (!block || ['air','water'].includes(block) || distance(this.eye(),center)>5) return;
    if (q.status===0) { this.dig=key; return; }
    if (this.dig!==key) return;
    this.dig=null;
    const mature=block==='wheat' && this.stateAt(at)===data.blocksByName.wheat.minStateId+7;
    this.setBlock(at,'air',undefined,!this.omitBreakReceipt.delete(key));
    if (block==='sugar_cane') {
      let count=1;
      for (let y=at.y+1;this.block(p(at.x,y,at.z))==='sugar_cane';y++) {
        this.setBlock(p(at.x,y,at.z),'air');
        count++;
      }
      this.drop(center,'sugar_cane',count);
      return;
    }
    const drop = this.loot.get(key) ?? (block==='coal_ore' ? 'coal' : mature ? 'wheat' : null);
    if (drop) this.drop(center,drop);
    if (mature) this.drop(p(center.x+.05,center.y,center.z),'wheat_seeds');
  }

  onUse(q) {
    this.send('acknowledge_player_digging',{ sequenceId:q.sequence });
    const at=q.location, support=this.block(at), hand=q.hand===1 ? 45 : 36+this.hotbar, held=this.slots[hand];
    if (!support || support==='air' || distance(this.eye(),p(at.x+.5,at.y+.5,at.z+.5))>5) return;
    if (support==='crafting_table' || support==='chest') { this.open(support,at); return; }
    const face=faces[q.direction];
    if (!held || !face) return;
    const target=p(at.x+face[0],at.y+face[1],at.z+face[2]);
    if (held.name==='stone_hoe' && q.direction===1 && ['grass_block','dirt'].includes(support) && this.block(target)==='air') {
      this.setBlock(at,'farmland');
      return;
    }
    const targetBlock=this.block(target);
    if (targetBlock!=='air' && !(held.name==='crafting_table' && targetBlock==='grass')) return;
    const plant=held.name==='wheat_seeds' && support==='farmland' && q.direction===1;
    if (!plant && !['crafting_table','oak_planks','cobblestone'].includes(held.name)) return;
    this.setBlock(target,plant?'wheat':held.name);
    this.setSlot(hand,held.name,held.count-1);
  }
}

export async function protocolStack(world, opts = {}) {
  await world.listen();
  // Mineflayer's once() leaves its 20s timeout referenced even after the reply.
  // Keep deadlines real during every scenario; stop these library waits from
  // holding the process open only after the bot and server are closed.
  const waits = new Map();
  const monitor = createHook({
    init(id, type, _trigger, timer) {
      if (type === 'Timeout' && /[\\/]mineflayer[\\/]lib[\\/]promise_utils\.js:/.test(new Error().stack)) waits.set(id,timer);
    },
    destroy(id) { waits.delete(id); },
  }).enable();
  const profile = { name:'local', username:'GeminiOVO', auth:'offline', version:VERSION, owners:[OWNER], ...world.endpoint };
  const body = new MineflayerAdapter({ createDriver:()=>createMineflayerDriver(profile,{ digConfirmTimeoutMs:350 }) });
  const core = new DaemonCore({
    body, runner:opts.runner ?? new ScriptRunner({ overrideDir:null }), owners:new OwnerRegistry({ owners:[OWNER] }),
    profileMeta:{ local:{ owners:[OWNER], autoDefend:true } }, ownerAck:false, ambientChat:false, ...opts,
  });
  return { world, body, core, get driver() { return body.driver; }, close:async()=>{
    try { await core.close(); }
    finally {
      try { await world.close(); }
      finally {
        monitor.disable();
        for (const timer of waits.values()) timer.unref();
      }
    }
  } };
}

export const point = p;
