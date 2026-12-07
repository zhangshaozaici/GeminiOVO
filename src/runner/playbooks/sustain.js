export const META = Object.freeze({
  id: 'sustain',
  version: 1,
  description: 'Maintain readiness (food, health, tools, armor, weapon, shield, torches, rest) via inventory, drops, chests, and budgeted craft.',
});

const OVERWORLD_DIMENSIONS = new Set(['overworld', 'minecraft:overworld', 'overworld_caves', 'minecraft:overworld_caves']);
const TIER_TO_SWORD = Object.freeze({ 1: 'wooden_sword', 2: 'stone_sword', 3: 'iron_sword', 4: 'diamond_sword', 5: 'netherite_sword' });
const NETHER_BUILDING_STOCK = /^(?:stone|cobblestone|mossy_cobblestone|granite|diorite|andesite|tuff|deepslate|cobbled_deepslate|blackstone|netherrack|basalt|end_stone|obsidian|dirt|(?:polished_)?blackstone_bricks|stone_bricks|deepslate_bricks|nether_bricks)$/;
const RAW_MEATS = new Set(['mutton', 'beef', 'porkchop', 'chicken', 'rabbit', 'cod', 'salmon']);

function isBedUnsafeDimension(snap) {
  return snap?.bedWorks === false || (typeof snap?.dimension === 'string' && snap.dimension.length > 0 && !OVERWORLD_DIMENSIONS.has(snap.dimension));
}

export async function run(params = {}, ctx = {}) {
  const { mc, helpers } = ctx;
  const rawNeeds = Array.isArray(params.needs) && params.needs.length > 0 ? params.needs : ['auto'];
  const allowedMaterials = Array.isArray(params.craftBudget) ? new Set(params.craftBudget) : null;
  const diamondAuthorized = params.allowDiamondCraft === true;
  const minFood = params.minFood ?? 14;
  const minHealth = params.minHealth ?? 12;
  const mission = ctx.runtimeCtx?.mission;
  const minDurability = params.minDurability ?? (mission?.isRecovery && mission.playbook === 'gather' ? mission.params?.minDurability ?? 2 : 3);
  const maxCrafts = params.maxCrafts ?? 8;
  const craftCounter = { left: maxCrafts };
  const peeksByCat = Object.create(null);
  const peekFor = (cat) => (peeksByCat[cat] ??= { count: 0 });
  const checkedChests = new Map();

  let snap = await mc.observe({ what: 'state' });
  let didMutate = false;
  const satisfied = [];
  const unresolved = [];
  const foodCount = (s) => helpers.countItem(s, (name) => helpers.catalog.isSafeFood(name));
  let nether, shelterNext, restMeta;

  const placedStations = [];
  let fatalEncountered = false;
  const blockedReceipt = (receipt) => {
    if (helpers.classifyReceipt(receipt).isUnknown || receipt?.effects === 'unknown') fatalEncountered = true;
    return helpers.failReceipt({
      playbook: 'sustain', snap, confirmed: satisfied.length, remaining: Math.max(1, unresolved.length),
      reason: receipt.reason ?? 'readiness_blocked', ...(receipt.effects && { effects: receipt.effects }),
    });
  };
  const checkFatal = (acq) => (helpers.classifyReceipt(acq).isUnknown || acq?.closeBlocked)
    ? blockedReceipt(acq) : null;

  const equipVerified = async (itemName, destination, slot, itemRef) => {
    const eq = await mc.equip({ item: itemName, destination, ...(slot !== undefined && { slot }), ...(itemRef && { itemRef }) });
    if (helpers.classifyReceipt(eq).isUnknown) return { ok: false, fatal: true, ...helpers.mutationFailure(eq) };
    if (!helpers.confirmedOk(eq) || eq.equipped === false) return { ok: false, fatal: false, reason: eq?.reason ?? 'equip_failed' };
    didMutate = true;
    return { ok: true };
  };

  const acquireOpts = { allowChestSearch: params.allowChestSearch !== false, chestSearchRadius: params.chestSearchRadius ?? 16, maxChestPeeks: params.maxChestPeeks ?? 3, checkedChests, allowDiamondCraft: diamondAuthorized, allowIronCraft: params.allowIronCraft !== false, craftBudget: allowedMaterials, maxCrafts, craftCounter, allowPlaceTable: params.allowPlaceTable !== false, prepWood: true, ensureTable: true, allowWoodConversion: true, minDurability, placedStations };
  const acquire = (req, extra, cat = req?.kind ?? 'item') => helpers.acquireItemOrGear(mc, snap, req, { ...acquireOpts, peeksUsed: peekFor(cat), ...extra });

  const expanded = [];
  const addNeed = (n) => { if (!expanded.includes(n)) expanded.push(n); };
  for (const need of rawNeeds) {
    if (need === 'auto') {
      if ((snap.food ?? 20) < minFood || (snap.health ?? 20) < minHealth || foodCount(snap) < (params.foodMinStock ?? 0)) addNeed('food');
      const reqTier = Math.max(1, params.minToolTier ?? 0, params.toolItem || params.tool ? helpers.toolTier(params.toolItem ?? params.tool) : 0);
      if (helpers.bestPickaxeTier(snap) < reqTier) addNeed('tool');
      else {
        const win = await mc.observe({ what: 'window' });
        const pickaxes = win?.playerSlots?.filter((s) => helpers.toolTier(s.name) >= reqTier) ?? [];
        if (pickaxes.some((s) => s.name === snap.equipment?.hand && helpers.durabilityLeft(s) < minDurability) ||
            (pickaxes.length && !pickaxes.some((s) => helpers.durabilityLeft(s) >= minDurability))) addNeed('tool');
      }
      if (!snap.equipment?.offhand && helpers.countItem(snap, 'shield') > 0) addNeed('auto_shield');
      if (params.torchMin != null && helpers.countItem(snap, 'torch') < params.torchMin) addNeed('torch');
    } else if (need === 'gear') {
      addNeed('armor');
      addNeed('weapon');
      addNeed('shield');
    } else {
      addNeed(need);
    }
  }

  const resolveWeaponTarget = () => {
    const explicitTool = params.toolItem ?? params.tool ?? null;
    const explicitRank = explicitTool ? helpers.catalog.weaponRank(explicitTool) : 0;
    const tierSword = params.minToolTier != null ? TIER_TO_SWORD[Math.max(1, Math.min(5, Math.floor(Number(params.minToolTier) || 1)))] : null;
    const tierRank = tierSword ? helpers.catalog.weaponRank(tierSword) : 0;
    return { minRank: Math.max(0.1, explicitRank, tierRank), item: explicitRank > 0 ? explicitTool : null };
  };

  const addPulls = (snapArg, rem, armorSlots = ['head', 'torso', 'legs', 'feet']) => {
    const pulls = [], cat = helpers.catalog, inv = snapArg?.inventory ?? {}, eq = snapArg?.equipment ?? {};
    const names = Object.entries(inv).filter(([, c]) => c > 0).map(([n]) => n);
    if (rem.includes('armor')) {
      for (const s of armorSlots) {
        const rankOf = (n) => (cat.armorSlotFor(n) === s ? cat.armorRank(n) : 0);
        if (Math.max(cat.armorRank(eq[s]), ...names.map(rankOf)) === 0) pulls.push({ matches: (n) => rankOf(n) >= 1, rankOf, minBestRank: 0, count: 1 });
      }
    }
    if (rem.includes('weapon')) {
      const { minRank } = resolveWeaponTarget(), best = Math.max(cat.weaponRank(eq.hand), ...names.map(cat.weaponRank));
      if (best < minRank) pulls.push({ matches: (n) => cat.weaponRank(n) >= minRank, rankOf: (n) => cat.weaponRank(n), minBestRank: best, count: 1 });
    }
    if (rem.includes('shield') && eq.offhand !== 'shield' && eq.hand !== 'shield' && !(inv.shield > 0)) {
      pulls.push({ matches: (n) => n === 'shield', rankOf: (n) => (n === 'shield' ? 1 : 0), minBestRank: 0, count: 1 });
    }
    return pulls;
  };

  const acquireAndEquip = async (deficit, req, dest, fallbackReason, extraOpts = {}) => {
    const acq = await acquire(req, extraOpts, deficit);
    const f = checkFatal(acq);
    if (f) return f;
    snap = acq.snap ?? await mc.observe({ what: 'state' });
    if (acq.source === 'craft' || acq.source === 'chest' || acq.source === 'drop') didMutate = true;
    if (!acq.ok) { unresolved.push({ deficit, reason: acq.reason ?? fallbackReason }); return null; }
    if (dest === 'off-hand' && snap.equipment?.offhand === 'shield' && acq.alreadyEquipped) { satisfied.push(deficit); return null; }
    const eq = await equipVerified(acq.item, dest, acq.slot, acq.itemRef);
    if (eq.fatal) return blockedReceipt(eq);
    if (!eq.ok) { unresolved.push({ deficit, reason: eq.reason }); return null; }
    satisfied.push(deficit);
    return null;
  };

  try {
  for (let deficitIdx = 0; deficitIdx < expanded.length; deficitIdx++) {
    const deficit = expanded[deficitIdx];
    const remainingDeficits = expanded.slice(deficitIdx);

    if (deficit === 'food') {
      const effectiveMinFood = (snap.health ?? 20) < minHealth ? Math.max(minFood, 18) : minFood;
      const eaten = await helpers.eatIfNeeded(snap, { minFood: effectiveMinFood });
      if (eaten.fatal) return blockedReceipt(eaten);
      if (eaten.ate) {
        didMutate = true;
        snap = await mc.observe({ what: 'state' });
      }
      let satisfiedFood = Boolean(eaten.reachedTarget || (snap.food ?? 20) >= effectiveMinFood);
      let foodFailReason = eaten.reason;

      for (let tries = 0; !satisfiedFood && tries < 4; tries++) {
        const foodBatchCount = Math.max(4, Math.ceil((effectiveMinFood - (snap.food ?? 0)) / 2) + 2);
        const acq = await acquire({ kind: 'food', count: foodBatchCount, minCount: 1 });
        const f = checkFatal(acq);
        if (f) return f;
        snap = acq.snap ?? await mc.observe({ what: 'state' });
        if (acq.source === 'craft' || acq.source === 'chest' || acq.source === 'drop') didMutate = true;
        if (!acq.ok && !helpers.pickSafeFood(snap)) { foodFailReason = acq.reason ?? foodFailReason; break; }
        const eatNext = await helpers.eatIfNeeded(snap, { minFood: effectiveMinFood });
        if (eatNext.fatal) return blockedReceipt(eatNext);
        if (eatNext.ate) {
          didMutate = true;
          snap = await mc.observe({ what: 'state' });
        }
        if (eatNext.reachedTarget || (snap.food ?? 20) >= effectiveMinFood) { satisfiedFood = true; break; }
        if (!eatNext.ate) { foodFailReason = eatNext.reason ?? 'eat_failed'; break; }
        foodFailReason = eatNext.reason ?? foodFailReason;
      }

      if (!satisfiedFood) {
        const hasRawMeat = Object.entries(snap?.inventory ?? {}).some(([n, c]) => c > 0 && RAW_MEATS.has(n));
        unresolved.push({ deficit: 'food', reason: hasRawMeat ? 'raw_food_needs_smelt' : (foodFailReason ?? 'insufficient_food') });
        continue;
      }
      const stockTarget = params.foodMinStock ?? 0;
      if (foodCount(snap) < stockTarget) {
        const acq = await acquire({ kind: 'food', count: stockTarget });
        const fatal = checkFatal(acq);
        if (fatal) return fatal;
        snap = acq.snap ?? snap;
        if (foodCount(snap) < stockTarget) { unresolved.push({ deficit: 'food', reason: 'insufficient_food_stock' }); continue; }
      }
      if ((snap.health ?? 20) < minHealth) {
        if ((snap.health ?? 20) <= 10) {
          const healItem = helpers.countItem(snap, 'golden_apple') > 0
            ? 'golden_apple'
            : (helpers.countItem(snap, 'enchanted_golden_apple') > 0 ? 'enchanted_golden_apple' : null);
          if (healItem) {
            const eq = await equipVerified(healItem, 'hand');
            if (eq.fatal) return blockedReceipt(eq);
            if (eq.ok) {
              const useRes = await mc.use({ via: 'held', gesture: 'hold', holdMs: 2100 });
              if (helpers.classifyReceipt(useRes).isUnknown) return blockedReceipt(helpers.mutationFailure(useRes));
              if (useRes?.status === 'ok') {
                didMutate = true;
                snap = await mc.observe({ what: 'state' });
              }
            }
          }
        }
        if ((snap.health ?? 20) < minHealth && (snap.food ?? 20) >= 18 && typeof mc.wait === 'function') {
          let prevHealth = snap.health ?? 20, stagnant = 0;
          for (let r = 0; r < 6 && (snap.health ?? 20) < minHealth && (snap.food ?? 20) >= 18; r++) {
            if (ctx.budget?.nearLimit?.(0, 6)) break;
            const wallLeft = typeof ctx.budget?.remainingWallMs === 'function' ? ctx.budget.remainingWallMs() : Infinity;
            if (Number.isFinite(wallLeft) && wallLeft <= 3000) break;
            await mc.wait({ durationMs: Number.isFinite(wallLeft) ? Math.min(2000, Math.max(200, wallLeft - 2500)) : 2000 }).catch(() => {});
            snap = await mc.observe({ what: 'state' });
            const curH = snap.health ?? 20;
            if (curH >= minHealth) break;
            if (curH > prevHealth) { prevHealth = curH; stagnant = 0; }
            else if (++stagnant >= 2) break;
          }
        }
        if ((snap.health ?? 20) < minHealth) unresolved.push({ deficit: 'food', reason: 'low_health' });
        else satisfied.push('food');
      } else {
        satisfied.push('food');
      }
    } else if (deficit === 'tool') {
      const explicitTool = params.toolItem ?? params.tool ?? null;
      const explicitTier = explicitTool ? helpers.toolTier(explicitTool) : 0;
      const minToolTier = Math.max(params.minToolTier ?? 0, explicitTier);
      const isNonPickaxe = Boolean(explicitTool && explicitTier === 0);
      const req = isNonPickaxe
        ? { item: explicitTool, exact: true, count: 1 }
        : { kind: 'tool', ...(explicitTool && { item: explicitTool }), minTier: Math.max(1, minToolTier), count: 1 };
      const fatal = await acquireAndEquip('tool', req, 'hand', 'missing_tool');
      if (fatal) return fatal;
    } else if (deficit === 'armor') {
      const slots = ['head', 'torso', 'legs', 'feet'];
      let coveredSlots = 0, equipError = null, acquireError = null;
      const win = await mc.observe({ what: 'window' });
      const gear = win?.armorSlots ?? [];
      const armorSlot = { head: 5, torso: 6, legs: 7, feet: 8 };
      const inNether = snap?.dimension === 'the_nether' || snap?.dimension === 'minecraft:the_nether';
      const isGoldArmor = (n) => typeof n === 'string' && n.startsWith('golden_');
      const hasBinding = (p) => Boolean(p && (
        (Array.isArray(p.enchants) && p.enchants.some((e) => e?.name === 'binding_curse' || e?.id === 'minecraft:binding_curse')) ||
        /binding_curse/i.test(JSON.stringify(p.nbt ?? ''))
      ));
      let wornGoldCount = slots.filter((s) => isGoldArmor(snap.equipment?.[s])).length;
      for (let i = 0; i < slots.length; i++) {
        const slot = slots[i];
        const curName = snap.equipment?.[slot];
        const curPiece = gear.find((s) => s.slot === armorSlot[slot]);
        if ((slot === 'torso' && curName === 'elytra') || (slot === 'head' && curName === 'carved_pumpkin') || hasBinding(curPiece)) {
          coveredSlots++;
          continue;
        }
        const worn = Boolean(curPiece && helpers.durabilityLeft(curPiece) < minDurability);
        const curRank = worn ? 0 : helpers.catalog.armorRank(curName);
        if (inNether && isGoldArmor(curName) && wornGoldCount <= 1 && !worn) {
          coveredSlots++;
          continue;
        }
        const acq = await acquire({ kind: 'armor', slot, minRank: curRank || 1 }, { extraPulls: addPulls(snap, remainingDeficits, slots.slice(i + 1)) }, 'armor');
        const f = checkFatal(acq);
        if (f) return f;
        snap = acq.snap ?? await mc.observe({ what: 'state' });
        if (!acq.ok) {
          if (worn) equipError ??= 'worn_armor_no_replacement';
          acquireError ??= acq.reason;
          continue;
        }
        if (inNether && isGoldArmor(curName) && !isGoldArmor(acq.item) && wornGoldCount <= 1) {
          coveredSlots++;
          continue;
        }
        if (acq.alreadyEquipped && curRank > 0 && helpers.catalog.armorRank(acq.item) <= curRank) { coveredSlots++; continue; }
        const eq = await equipVerified(acq.item, slot, acq.slot);
        if (eq.fatal) return blockedReceipt(eq);
        if (!eq.ok) equipError = eq.reason;
        else {
          if (isGoldArmor(curName) && !isGoldArmor(acq.item)) wornGoldCount--;
          if (!isGoldArmor(curName) && isGoldArmor(acq.item)) wornGoldCount++;
          coveredSlots++;
          snap = await mc.observe({ what: 'state' });
        }
      }
      if (equipError) unresolved.push({ deficit: 'armor', reason: equipError });
      else if (coveredSlots > 0) satisfied.push('armor');
      else unresolved.push({ deficit: 'armor', reason: acquireError ?? 'missing_armor' });
    } else if (deficit === 'weapon') {
      const wt = resolveWeaponTarget(), extraPulls = addPulls(snap, remainingDeficits.filter((d) => d !== deficit));
      const fatal = await acquireAndEquip('weapon', { kind: 'weapon', minRank: wt.minRank, ...(wt.item && { item: wt.item }) }, 'hand', 'missing_weapon', { extraPulls });
      if (fatal) return fatal;
    } else if (deficit === 'shield') {
      const extraPulls = addPulls(snap, remainingDeficits.filter((d) => d !== deficit));
      const fatal = await acquireAndEquip('shield', { kind: 'shield', count: 1 }, 'off-hand', 'missing_shield', { extraPulls });
      if (fatal) return fatal;
    } else if (deficit === 'auto_shield') {
      if (!expanded.includes('shield') && !snap.equipment?.offhand && helpers.countItem(snap, 'shield') > 0) {
        const eq = await equipVerified('shield', 'off-hand');
        if (eq.fatal) return blockedReceipt(eq);
        if (!eq.ok) unresolved.push({ deficit: 'shield', reason: eq.reason });
        else satisfied.push('shield');
      }
    } else if (deficit === 'torch') {
      const torchTarget = params.torchMin ?? 4;
      if (helpers.countItem(snap, 'torch') >= torchTarget) {
        satisfied.push('torch');
      } else {
        const acq = await acquire({ item: 'torch', exact: true, count: torchTarget }, { allowCraft: false }, 'torch');
        const f = checkFatal(acq);
        if (f) return f;
        snap = acq.snap ?? await mc.observe({ what: 'state' });
        const afterBorrow = helpers.countItem(snap, 'torch');
        if (afterBorrow >= torchTarget) {
          satisfied.push('torch');
        } else {
          const crafted = await helpers.craftRecipe('torch', Math.max(1, params.count ?? Math.ceil((torchTarget - afterBorrow) / 4)), { ...acquireOpts, peeksUsed: peekFor('torch'), snap });
          if (crafted.snap) snap = crafted.snap;
          if (crafted.fatal) return blockedReceipt(crafted);
          if (crafted.ok && helpers.countItem(snap, 'torch') >= torchTarget) { didMutate = true; satisfied.push('torch'); }
          else unresolved.push({ deficit: 'torch', reason: crafted.reason ?? 'insufficient_torches' });
        }
      }
    } else if (deficit === 'nether_prep') {
      const gold = (name) => /^golden_(helmet|chestplate|leggings|boots)$/.test(name);
      const gear = await mc.observe({ what: 'window' });
      const usable = (slot) => helpers.durabilityLeft(slot) >= minDurability;
      const slotId = { head: 5, torso: 6, legs: 7, feet: 8 };
      const wearsGold = Object.entries(snap.equipment ?? {}).find(([slot, name]) => gold(name) && slot in slotId &&
        !gear?.armorSlots?.some((piece) => piece.slot === slotId[slot] && !usable(piece)));
      const armor = (gear?.playerSlots ?? []).filter((piece) => piece.slot >= 9 && piece.slot <= 44 && gold(piece.name) && usable(piece))
        .sort((a, b) => helpers.catalog.armorRank(snap.equipment?.[helpers.catalog.armorSlotFor(a.name)]) -
          helpers.catalog.armorRank(snap.equipment?.[helpers.catalog.armorSlotFor(b.name)]))[0];
      const flint = (gear?.playerSlots ?? []).filter((s) => s.name === 'flint_and_steel');
      nether = {
        goldArmor: wearsGold?.[1] ?? null,
        flintAndSteel: flint.length ? flint.some(usable) : helpers.countItem(snap, 'flint_and_steel') > 0,
        food: foodCount(snap), foodRequired: params.netherFoodMin ?? 8,
        blocks: helpers.countItem(snap, (name) => NETHER_BUILDING_STOCK.test(name)), blocksRequired: params.netherBlocksMin ?? 32,
      };
      const missing = [];
      if (!nether.flintAndSteel) missing.push('flint_and_steel');
      if (nether.food < nether.foodRequired) missing.push('food');
      if (nether.blocks < nether.blocksRequired) missing.push('nonflammable_blocks');
      if (!wearsGold && !armor) missing.push('gold_armor');
      if (!wearsGold && armor) {
        const eq = await equipVerified(armor.name, helpers.catalog.armorSlotFor(armor.name), armor.slot);
        if (eq.fatal) return blockedReceipt(eq);
        if (!eq.ok) missing.push('equip_gold_armor');
        else nether.goldArmor = armor.name;
      }
      nether.missing = missing;
      if (missing.length) unresolved.push({ deficit, reason: 'nether_kit_incomplete' });
      else satisfied.push(deficit);
    } else if (deficit === 'rest') {
      if (isBedUnsafeDimension(snap)) { unresolved.push({ deficit: 'rest', reason: 'bed_unsafe_dimension' }); continue; }
      const beds = params.bedPos ? [{ pos: params.bedPos }] : await mc.find({ kind: 'blocks', name: '#beds', radius: params.bedRadius ?? 16, limit: 4 });
      if (!beds.length) {
        unresolved.push({ deficit: 'rest', reason: 'no_bed_found' });
        shelterNext = { playbook: 'survey', params: { kind: 'shelter', radius: params.bedRadius ?? 12 } };
        continue;
      }
      const beforeSnap = snap;
      let useBed = null;
      for (const cand of beds.slice(0, 4)) {
        useBed = await helpers.retryOnReflexPause(() => mc.use({ via: 'block', aim: { pos: cand.pos }, autoApproach: true }));
        if (helpers.classifyReceipt(useBed).isUnknown) return blockedReceipt(helpers.mutationFailure(useBed));
        if (useBed?.status === 'ok' || useBed?.bedStatus === 'monsters_nearby' || useBed?.bedStatus === 'not_possible_now' || useBed?.bedStatus === 'respawn_set_only') break;
      }
      if (useBed?.status !== 'ok') { unresolved.push({ deficit: 'rest', reason: useBed?.reason ?? 'rest_failed' }); continue; }
      if (useBed?.bedStatus === 'monsters_nearby' || useBed?.bedStatus === 'not_possible_now') {
        unresolved.push({ deficit: 'rest', reason: useBed.bedStatus });
        continue;
      }
      if (useBed?.bedStatus === 'respawn_set_only' && beforeSnap?.env?.dayPhase !== 'night' && beforeSnap?.env?.dayPhase !== 'dusk' && beforeSnap?.env?.weather !== 'thunder') {
        unresolved.push({ deficit: 'rest', reason: 'respawn_set_only' });
        continue;
      }
      const totalWaitMs = Math.max(0, params.sleepWaitMs ?? 6500);
      let waited = 0, seenSleeping = false, daySkipped = false, afterSnap = beforeSnap;
      do {
        const stepMs = Math.min(500, Math.max(0, totalWaitMs - waited));
        if (stepMs > 0 && typeof mc.wait === 'function') {
          await mc.wait({ durationMs: stepMs }).catch(() => {});
          waited += stepMs;
        }
        afterSnap = (await mc.observe({ what: 'state' })) ?? afterSnap;
        snap = afterSnap;
        if (afterSnap?.isSleeping === true) seenSleeping = true;
        daySkipped = (['night', 'dusk'].includes(beforeSnap?.env?.dayPhase) && (afterSnap?.env?.dayPhase === 'dawn' || afterSnap?.env?.dayPhase === 'day')) ||
          (beforeSnap?.env?.weather === 'thunder' && afterSnap?.env?.weather && afterSnap.env.weather !== 'thunder') ||
          (beforeSnap?.time?.isDay === false && afterSnap?.time?.isDay === true);
        if (daySkipped || (seenSleeping && afterSnap?.isSleeping === false)) break;
        if (waited >= totalWaitMs || stepMs === 0) break;
      } while (waited < totalWaitMs);
      const stillSleeping = afterSnap?.isSleeping === true;
      const slept = daySkipped || stillSleeping || (seenSleeping && afterSnap?.isSleeping === false);
      if (slept) {
        didMutate = true;
        satisfied.push('rest');
        if (stillSleeping && !daySkipped) {
          let wokeUp = false;
          if (waited >= totalWaitMs && totalWaitMs >= 6000 && typeof mc.control === 'function') {
            const wRes = await mc.control({ action: 'wake' }).catch(() => null);
            wokeUp = Boolean(wRes && wRes.status === 'ok');
          }
          restMeta = { sleeping: !wokeUp, nightSkipped: false, ...(wokeUp && { wokeUp: true }), note: 'waiting_other_players' };
        } else if (daySkipped) {
          restMeta = { sleeping: false, nightSkipped: true };
        }
      } else {
        let failReason = useBed?.bedStatus === 'respawn_set_only' ? 'respawn_set_only' : 'sleep_not_confirmed';
        if (failReason === 'sleep_not_confirmed' && typeof mc.find === 'function') {
          const hostiles = await mc.find({ kind: 'entities', category: 'hostile', radius: 10, limit: 4 }).catch(() => []);
          if (Array.isArray(hostiles) && hostiles.length > 0) failReason = 'monsters_nearby';
        }
        if (failReason === 'sleep_not_confirmed') {
          const dp = afterSnap?.env?.dayPhase;
          if (afterSnap?.env?.weather !== 'thunder' && ((dp && !['night', 'dusk'].includes(dp)) || afterSnap?.time?.isDay === true)) {
            failReason = 'not_night_or_thunder';
          }
        }
        unresolved.push({ deficit: 'rest', reason: failReason });
      }
    }
  }
  } finally {
    if (!fatalEncountered && placedStations.length > 0 && typeof helpers.reclaimStation === 'function') {
      for (const st of placedStations.reverse()) {
        const rec = await helpers.reclaimStation(st.pos, st.item, snap, { ctx, furnaceEmpty: true });
        if (rec?.snap) snap = rec.snap;
      }
    }
  }

  if (didMutate) snap = await mc.observe({ what: 'state' });
  return { ...helpers.buildReceipt({
    status: unresolved.length ? 'escalate' : 'ok',
    playbook: 'sustain',
    confirmed: satisfied.length,
    remaining: unresolved.length,
    ...(unresolved.length && { reason: unresolved[0].reason, decision: shelterNext ? ['find_shelter', 'build_emergency_bunker'] : ['gather_missing_materials', 'adjust_craft_budget'] }),
    stateSummary: helpers.summarizeState(snap),
  }), readiness: satisfied, ...(unresolved.length && { deficits: unresolved }),
    ...(nether && { nether }), ...(shelterNext && { next: shelterNext }), ...(restMeta && restMeta) };
}
