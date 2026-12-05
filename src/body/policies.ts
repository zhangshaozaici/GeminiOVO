import { AsyncLocalStorage } from 'node:async_hooks';
import { benefitsFromFortune, prefersSilkTouch } from '../contracts/index.js';
import { RISKY_FOODS } from './survival/food-catalog.js';
import { itemDamageUsed, parseToolInfo } from './world-query/tool-snapshot.js';

function getEnchantLevel(item: any, enchName: string): number {
  const list = item?.enchants;
  if (!Array.isArray(list)) return 0;
  let best = 0;
  for (const e of list) {
    const n = String(e?.name ?? '').replace(/^minecraft:/, '');
    if (n === enchName) best = Math.max(best, Number(e?.lvl ?? e?.level ?? 1));
  }
  return best;
}

const tiers=['wooden','golden','stone','iron','diamond','netherite'];
const steady=(a: any,b: any)=>(a.slot??Infinity)-(b.slot??Infinity) || a.name.localeCompare(b.name);

const toolTypeId = (i: any) => (typeof i?.itemId === 'number' ? i.itemId : typeof i?.type === 'number' ? i.type : null);
const EFFECT_IDS_BY_NAME: Readonly<Record<string, number>> = Object.freeze({
  haste: 3, Haste: 3,
  mining_fatigue: 4, MiningFatigue: 4,
  conduit_power: 29, ConduitPower: 29,
});

export function normalizeMiningEffects(effects: any) {
  if (!effects) return {};
  if (Array.isArray(effects) || effects instanceof Map) {
    const out: Record<string, any> = {};
    const list = effects instanceof Map ? effects.values() : effects;
    for (const eff of list) {
      if (!eff) continue;
      const id = eff.id ?? EFFECT_IDS_BY_NAME[String(eff.name ?? '').replace(/^minecraft:/, '')];
      if (id != null) out[id] = { id, amplifier: eff.amplifier ?? 0, duration: eff.duration ?? 0 };
    }
    return out;
  }
  if (typeof effects === 'object') {
    let needsMap = false;
    for (const k of Object.keys(effects)) {
      if (EFFECT_IDS_BY_NAME[k.replace(/^minecraft:/, '')] !== undefined) { needsMap = true; break; }
    }
    if (!needsMap) return effects;
    const out = { ...effects };
    for (const [k, v] of Object.entries(effects) as [string, any][]) {
      const id = EFFECT_IDS_BY_NAME[k.replace(/^minecraft:/, '')];
      if (id == null) continue;
      out[id] = typeof v === 'number' ? { id, amplifier: Math.max(0, v - 1) } : { id, amplifier: v?.amplifier ?? 0 };
    }
    return out;
  }
  return {};
}

// Plan conservatively even with Unbreaking. Keep the item usable after the
// swing; one durability point left is not a navigation mining reserve.
export const miningWear=(item: any)=>item ? (item.name?.endsWith('_sword')?2:1) : 0;
export function miningDurability(item: any,def: any) {
  const max=item?.maxDurability??def?.maxDurability;
  return Number.isFinite(max) ? Math.max(0,max-(item.damage??itemDamageUsed(item))) : Infinity;
}
export function hasToolDurability(item: any,def: any,{allowFinalDurability=true}={}) {
  if (!item) return true;
  const remaining=miningDurability(item,def);
  if (!Number.isFinite(remaining)) return true;
  return allowFinalDurability ? remaining>0 : remaining>miningWear(item);
}

// The navigation lease may restrict tool choice for an individual cut. The
// driver reuses the same chooser, with other callers' selection unchanged.
const miningAdmission=new AsyncLocalStorage<any>();
export const withMiningAdmission=(admits: any,run: any)=>miningAdmission.run(admits,run);

// `items` have already been reconciled to the server's slot view. The same
// assessment prices a search edge and chooses the item when it is executed.
export function chooseMiningTool({block,items=[],held=null,requirePick=false,requireHarvestTool=false,harvestTools=block?.harvestTools,
  harvestToolNames=null,submerged=false,grounded=true,effects={},helmetEffects=[],admitsItem=(_i?: any)=>true,
  allowFinalDurability=true,reserveFinalWhenSpare=true,allowBreakEnchanted=false,allowDestroyEnderChest=false,
  preferSilkTouch=false,itemsByName=null}: Record<string, any>) {
  if (!block) return {item:null,timeMs:Infinity,costMs:Infinity,reason:'changed'};
  const harvests=(i: any)=>{
    const tid=toolTypeId(i);
    if (harvestTools && tid!=null && harvestTools[tid]) return true;
    if (harvestToolNames && i?.name && harvestToolNames.has(i.name)) return true;
    if (block.canHarvest) return Boolean(block.canHarvest(tid));
    return !harvestTools && !harvestToolNames;
  };
  const scopedAdmission=miningAdmission.getStore();
  const isToolItem=(i: any)=>Boolean(i && (parseToolInfo(i.name) || ['pickaxe','axe','shovel','hoe','sword','shears'].includes(i.type)));
  const isEnchantedTool=(i: any)=>Boolean(i && isToolItem(i) && Array.isArray(i.enchants) && i.enchants.length>0);
  const isPreciousTool=(i: any)=>Boolean(i && isToolItem(i) && (isEnchantedTool(i) || /^(diamond|netherite)_/.test(i.name ?? '')));
  const durable=(i: any)=>{
    if (!i || !isToolItem(i)) return true;
    const def=itemsByName?.[i.name];
    if (!allowBreakEnchanted && isEnchantedTool(i) && miningDurability(i,def)<=Math.max(2,miningWear(i))) {
      return false;
    }
    return hasToolDurability(i,def,{allowFinalDurability});
  };
  const needsSilkForEnderChest = block.name === 'ender_chest' && !allowDestroyEnderChest;
  const legal=(i: any)=>durable(i) && admitsItem(i) && (!scopedAdmission || scopedAdmission(i)) &&
    (!requirePick || i?.name?.endsWith('_pickaxe')) && (!(requirePick || requireHarvestTool) || harvests(i)) &&
    (!needsSilkForEnderChest || getEnchantLevel(i,'silk_touch')>0);
  const toolWear=(i: any)=>isToolItem(i) ? miningWear(i) : 0;
  const hasHealthySpare=(i: any)=>{
    if (!i || !isToolItem(i)) return true;
    const rem=miningDurability(i,itemsByName?.[i.name]);
    return isPreciousTool(i) ? rem>Math.max(3,miningWear(i)+1) : rem>miningWear(i);
  };
  const candidates=[
    ...(legal(held)?[held]:[]),
    ...items.filter((i: any)=>i && i!==held && (held?.slot==null || i.slot!==held.slot) && legal(i)),
    ...(held!=null && !(requirePick || requireHarvestTool || needsSilkForEnderChest) && legal(null) ? [null] : []),
  ];
  if (!candidates.length) {
    return {item:null,timeMs:Infinity,costMs:Infinity,reason:needsSilkForEnderChest ? 'needs_silk_touch' : 'pickaxe_tier'};
  }
  const wantSilk = Boolean(preferSilkTouch || prefersSilkTouch(block.name));
  const wantFortune = Boolean(!wantSilk && benefitsFromFortune(block.name));
  const enchantScore = (i: any) => {
    if (!i) return 0;
    const silk = getEnchantLevel(i, 'silk_touch');
    const fort = getEnchantLevel(i, 'fortune');
    if (wantSilk) return silk > 0 ? 10 : 0;
    if (wantFortune) return fort > 0 ? 10 + fort : (silk > 0 ? 1 : 0);
    return 0;
  };
  const normEffects=normalizeMiningEffects(effects);
  const hasAqua=helmetEffects?.some?.((e: any)=>String(e?.name??'').includes('aqua_affinity'));
  const hasHealthyCandidate=reserveFinalWhenSpare && candidates.some(i=>i && isToolItem(i) && hasHealthySpare(i));
  let choice;
  for (const item of candidates) {
    const swap=item!==held;
    const swapMs=swap ? (item ? (item.slot>=36 && item.slot<=44?50:250) : (held && parseToolInfo(held.name)?50:0)) : 0;
    const tid=toolTypeId(item);
    const enchants=[...(item?.enchants??[]),...helmetEffects];
    let timeMs=block.digTime?.(tid,false,submerged,!grounded,enchants,normEffects);
    if (timeMs===undefined) {
      const matching=item && (harvestTools?.[tid] || (harvestToolNames && harvestToolNames.has(item.name)) ||
        (/_(?:ore|stone)$|^stone$/.test(block.name) && item.name.endsWith('_pickaxe')) ||
        (/_log$|_stem$/.test(block.name) && /_axe$/.test(item.name)));
      const tier=item?tiers.indexOf(item.name.split('_')[0]):-1;
      let mult=matching?Math.max(2,tier+2):1;
      if (submerged && !hasAqua) mult/=5;
      if (!grounded) mult/=5;
      timeMs=(block.hardness??1)*1500/mult;
    }
    const costMs=timeMs+swapMs;
    const wear=toolWear(item), bestWear=choice ? toolWear(choice.item) : Infinity;
    const healthy=!hasHealthyCandidate || hasHealthySpare(item);
    const bestHealthy=choice ? (!hasHealthyCandidate || hasHealthySpare(choice.item)) : false;
    const eScore=enchantScore(item), bestEScore=choice ? enchantScore(choice.item) : -Infinity;
    const better = !choice ||
      eScore > bestEScore ||
      (eScore === bestEScore && (
        Number(healthy) > Number(bestHealthy) ||
        (healthy === bestHealthy && (
          costMs < choice.costMs ||
          (costMs === choice.costMs && (
            wear < bestWear ||
            (wear === bestWear && (!swap && choice.swap ||
              (swap === choice.swap && item && choice.item && steady(item, choice.item) < 0)))
          ))
        ))
      ));
    if (better) choice={item,timeMs,costMs,swap};
  }
  return choice ?? { item: null, timeMs: Infinity, costMs: Infinity, reason: needsSilkForEnderChest ? 'needs_silk_touch' : 'pickaxe_tier' };
}

const HEALING_PRIORITY_FOODS = new Set(['enchanted_golden_apple', 'golden_apple']);

export function chooseFood(items: any,foods: any,{item,safeOnly=true,preferHealing=false}: Record<string, any>={}) {
  if (item) return items.find((i: any)=>i.name===item && Boolean(foods?.[item]) && (!safeOnly || !RISKY_FOODS.has(item)))??null;
  return items.filter((i: any)=>foods?.[i.name] && (!safeOnly || !RISKY_FOODS.has(i.name))).sort((a: any,b: any)=>
    (preferHealing ? Number(HEALING_PRIORITY_FOODS.has(b.name))-Number(HEALING_PRIORITY_FOODS.has(a.name)) : 0) ||
    Number(RISKY_FOODS.has(a.name))-Number(RISKY_FOODS.has(b.name)) || foods[b.name].foodPoints-foods[a.name].foodPoints || steady(a,b))[0]??null;
}

export function scoreThreat(entity: any,definitions: Record<string, any>={},related=entity.related===true) {
  if (related) return 3;
  if (entity.type==='hostile' || definitions[entity.name]?.type==='hostile') return 2;
  return entity.type==='player'?1:0;
}
