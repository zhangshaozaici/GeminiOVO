export interface CraftRecipeSpec { readonly ingredients: Readonly<Record<string, number>>; readonly requiresTable: boolean; readonly yield: number; }
const W='oak spruce birch jungle acacia dark_oak mangrove cherry crimson warped bamboo'.split(' ');
const S=['cobblestone','cobbled_deepslate','blackstone'];
const AB:Readonly<Record<string,string>>=Object.fromEntries('cobblestone stone cobbled_deepslate sandstone red_sandstone blackstone polished_andesite polished_diorite polished_granite polished_deepslate polished_blackstone stone_brick:stone_bricks brick:bricks deepslate_brick:deepslate_bricks deepslate_tile:deepslate_tiles polished_blackstone_brick:polished_blackstone_bricks nether_brick:nether_bricks quartz:quartz_block'.split(' ').map(e=>{const[k,v]=e.split(':');return[k,v??k];}));
const FX:Readonly<Record<string,readonly[Readonly<Record<string,number>>,number?,number?]>>={bucket:[{iron_ingot:3}],shears:[{iron_ingot:2},0],flint_and_steel:[{flint:1,iron_ingot:1},0],bread:[{wheat:3}],blast_furnace:[{furnace:1,iron_ingot:5,smooth_stone:3}],glass_pane:[{glass:6},1,16],ladder:[{stick:7},1,3],iron_bars:[{iron_ingot:6},1,16],iron_door:[{iron_ingot:6},1,3],iron_trapdoor:[{iron_ingot:4},0],stone_bricks:[{stone:4},0,4],polished_deepslate:[{cobbled_deepslate:4},0,4],deepslate_bricks:[{polished_deepslate:4},0,4],bricks:[{brick:4},0],sandstone:[{sand:4},0]};
const WA:Readonly<Record<string,readonly[number,number,number,number]>>={stairs:[6,0,4,1],slab:[3,0,6,1],door:[6,0,3,1],trapdoor:[6,0,2,1],fence:[4,2,3,1],fence_gate:[2,4,1,1],pressure_plate:[2,0,1,0],button:[1,0,1,0],sign:[6,1,3,1],boat:[5,0,1,1],raft:[5,0,1,1]};
const GS:Readonly<Record<string,readonly[number,number]>>={pickaxe:[3,2],axe:[3,2],hoe:[2,2],shovel:[1,2],sword:[2,1],helmet:[5,0],chestplate:[8,0],leggings:[7,0],boots:[4,0]};
const MM:Readonly<Record<string,string>>={iron:'iron_ingot',golden:'gold_ingot',diamond:'diamond',leather:'leather'};
export function dependencyRecipes(rawItem:string,bag:Readonly<Record<string,number>>={}):CraftRecipeSpec[]{
  const item=typeof rawItem==='string'?rawItem.trim().replace(/^minecraft:/,''):'';
  if(!item)return[];
  const rec=(ingredients:Record<string,number>,t:boolean|number=1,y=1):CraftRecipeSpec=>({ingredients,requiresTable:Boolean(t),yield:y});
  if(Object.hasOwn(FX,item)){const f=FX[item];return[rec({...f[0]},f[1]??1,f[2]??1)];}
  const ps=W.map(w=>`${w}_planks`).sort((a,b)=>(bag[b]??0)-(bag[a]??0));
  if(item.endsWith('_planks')){const w=item.slice(0,-7);if(!W.includes(w))return[];const fs=w==='bamboo'?['bamboo_block']:['crimson','warped'].includes(w)?[`${w}_stem`,`${w}_hyphae`]:[`${w}_log`,`${w}_wood`];return fs.flatMap(f=>[f,`stripped_${f}`]).map(f=>rec({[f]:1},0,w==='bamboo'?2:4));}
  if(item==='stick')return[...ps.map(p=>rec({[p]:2},0,4)),rec({bamboo:2},0)];
  if(item==='torch')return['coal','charcoal'].map(f=>rec({stick:1,[f]:1},0,4));
  if(item==='furnace')return S.map(p=>rec({[p]:8}));
  if(item==='smoker')return[...W.filter(w=>!['crimson','warped','bamboo'].includes(w)).map(w=>`${w}_log`),'crimson_stem','warped_stem'].map(l=>rec({furnace:1,[l]:4}));
  if(item==='crafting_table'||item==='chest')return ps.map(p=>rec({[p]:item==='chest'?8:4},item==='chest'));
  if(item==='barrel')return ps.map(p=>rec({[p]:6,[`${p.slice(0,-7)}_slab`]:2}));
  if(item==='shield')return ps.map(p=>rec({[p]:6,iron_ingot:1}));
  if(item.endsWith('_bed'))return ps.map(p=>rec({[`${item.slice(0,-4)}_wool`]:3,[p]:3}));
  for(const w of W){if(!item.startsWith(`${w}_`))continue;const suf=item.slice(w.length+1),sp=Object.hasOwn(WA,suf)?WA[suf]:null;if(sp&&(suf!=='raft'||w==='bamboo')&&(suf!=='boat'||w!=='bamboo'))return[rec({[`${w}_planks`]:sp[0],...(sp[1]?{stick:sp[1]}:{})},sp[3],sp[2])];}
  const m=/^(.+)_(stairs|slab|wall)$/.exec(item);
  if(m&&Object.hasOwn(AB,m[1])){const[c,y]=m[2]==='stairs'?[6,4]:m[2]==='slab'?[3,6]:[6,6];return[rec({[AB[m[1]]]:c},1,y)];}
  const gm=/^(wooden|stone|iron|golden|diamond|leather)_(\w+)$/.exec(item);
  if(!gm)return[];
  const sh=Object.hasOwn(GS,gm[2])?GS[gm[2]]:null;
  if(!sh)return[];
  return(gm[1]==='wooden'?ps:gm[1]==='stone'?S:[MM[gm[1]]]).map(p=>rec({[p]:sh[0],...(sh[1]?{stick:sh[1]}:{})}));
}
