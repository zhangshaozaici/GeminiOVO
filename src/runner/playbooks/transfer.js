export const META = Object.freeze({
  id: 'transfer',
  version: 1,
  description: 'Make inventory room safely, give items to visible players, and stash/fetch across multiple chests.',
});

const discardableBulk = () => globalThis.__SURVIVAL_CATALOGS.BULK_JUNK_ITEMS;
const FOOD_INGREDIENTS = new Set(['wheat', 'beef', 'porkchop', 'mutton', 'chicken', 'rabbit', 'cod', 'salmon', 'tropical_fish', 'pufferfish', 'egg']);
const OTHER_GEAR = new Set(['shield', 'bow', 'crossbow', 'trident', 'shears', 'flint_and_steel', 'fishing_rod', 'elytra', 'totem_of_undying', 'arrow', 'spectral_arrow']);
const OTHER_VALUABLES = new Set(['ancient_debris', 'netherite_scrap', 'quartz', 'amethyst_shard', 'ender_pearl', 'ender_eye', 'blaze_rod', 'nether_star', 'heart_of_the_sea', 'nautilus_shell', 'enchanted_book']);
const DEFAULT_STORAGE_TITLES = new Set(['', 'chest', 'large chest', 'barrel', 'trapped chest']);

function sortCategory(name, catalog, categories) {
  for (const [category, rule] of Object.entries(categories)) if (rule.items?.includes(name)) return category;
  if (catalog.isSafeFood(name) || FOOD_INGREDIENTS.has(name)) return 'food';
  if (OTHER_GEAR.has(name) || /_(?:sword|pickaxe|axe|hoe|shovel|helmet|chestplate|leggings|boots|bucket|horse_armor)$/.test(name)) return 'gear';
  if (catalog.isOreItemName(name) || OTHER_VALUABLES.has(name) || /_(?:ore|ingot|nugget)$/.test(name) ||
      /^(?:raw_)?(?:iron|gold|copper|coal|diamond|emerald|redstone|lapis|netherite)_block$/.test(name)) return 'valuables';
  if (catalog.isLogItemName(name) || /(?:stone|sand|gravel|dirt|grass_block|deepslate|planks|stairs|slab|wall|bricks|terracotta|concrete|glass|wool|netherrack|blackstone|quartz_block)$/.test(name)) return 'building';
  return 'organic';
}

function chestTitle(value) {
  if (typeof value !== 'string') return '';
  const flatten = (v) => typeof v === 'string' ? v
    : Array.isArray(v) ? v.map(flatten).join('') : `${v?.text ?? ''}${v?.extra ? flatten(v.extra) : ''}`;
  try { return flatten(JSON.parse(value)).trim().toLowerCase(); }
  catch { return value.trim().toLowerCase(); }
}

function normalizeWantedItems(params, mode, snap, helpers) {
  const out = Object.create(null);
  const flexibleItems = new Set();
  const explicitGlobalCount = params.count !== undefined && params.count !== null ? params.count : null;

  const defaultForBare = (name) => {
    if (explicitGlobalCount !== null) return explicitGlobalCount;
    if (mode === 'stash') {
      const owned = helpers.countItem(snap, name);
      return owned > 0 ? owned : 1;
    }
    if (mode === 'restock') return 1;
    if (mode === 'fetch') {
      if (helpers.catalog.isNonStackableItem(name)) return 1;
      flexibleItems.add(name);
      return 64;
    }
    // mode === 'give'
    if (helpers.catalog.isNonStackableItem(name)) return 1;
    const owned = helpers.countItem(snap, name);
    return owned > 0 ? Math.min(64, owned) : 1;
  };

  if (Array.isArray(params.items)) {
    for (const entry of params.items) {
      if (typeof entry === 'string') {
        out[entry] = (out[entry] ?? 0) + defaultForBare(entry);
      } else if (entry && typeof entry === 'object' && entry.item) {
        const qty = entry.count !== undefined && entry.count !== null
          ? entry.count
          : defaultForBare(entry.item);
        out[entry.item] = (out[entry.item] ?? 0) + qty;
      }
    }
    return { wantedMap: out, flexibleItems };
  }
  if (params.items && typeof params.items === 'object') {
    for (const [k, v] of Object.entries(params.items)) {
      if (typeof v === 'number' && v > 0) out[k] = v;
    }
    return { wantedMap: out, flexibleItems };
  }
  if (params.item) {
    out[params.item] = defaultForBare(params.item);
  }
  return { wantedMap: out, flexibleItems };
}

function sumOutstanding(map) {
  return Object.values(map).reduce((sum, n) => sum + Math.max(0, n || 0), 0);
}

function normalizeDropHeading(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return undefined;
    return { x: -Math.sin(raw) || 0, z: -Math.cos(raw) || 0 };
  }
  if (typeof raw === 'object') {
    if (typeof raw.yaw === 'number' && Number.isFinite(raw.yaw)) {
      return { x: -Math.sin(raw.yaw) || 0, z: -Math.cos(raw.yaw) || 0 };
    }
    const x = raw.x ?? raw.dx;
    const z = raw.z ?? raw.dz;
    if (typeof x === 'number' && Number.isFinite(x) && typeof z === 'number' && Number.isFinite(z) && Math.hypot(x, z) > 1e-6) {
      return { x: x || 0, z: z || 0 };
    }
  }
  return undefined;
}

export async function run(params = {}, ctx = {}) {
  const { mc, helpers, budget } = ctx;
  const mode = params.mode ?? (params.toPlayer || params.player ? 'give' : params.chestPos || params.chest || params.pos ? 'stash' : 'make_room');
  let snap = await mc.observe({ what: 'state' });

  if (mode === 'make_room') {
    const mission = ctx.runtimeCtx?.mission;
    const gathering = mission?.isRecovery && mission.playbook === 'gather' ? mission.params : null;
    const targetFree = gathering?.minEmptySlots ?? (gathering?.quotas || gathering?.workY != null ? 1 : undefined) ?? params.minEmptySlots ?? params.freeSlots ?? 4;
    const readCapacity = async () => {
      if (Number.isInteger(snap.emptySlots)) return snap.emptySlots;
      const view = await mc.observe({ what: 'window' });
      const playerSlots = view?.playerSlots;
      if (!Array.isArray(playerSlots)) return null;
      snap = { ...snap, emptySlots: 36 - new Set(playerSlots.filter((s) => s.slot >= 9 && s.slot <= 44 && s.count > 0).map((s) => s.slot)).size };
      return snap.emptySlots;
    };
    const initialFree = await readCapacity();
    if (initialFree === null) return helpers.failReceipt({ playbook: 'transfer', reason: 'capacity_unobserved', remaining: targetFree, snap });
    const keep = new Set([...(ctx.runtimeCtx?.policy?.keepItems ?? []), ...(params.keepItems ?? []), ...Object.keys(gathering?.quotas ?? {})]);
    const chestPos = params.chestPos ?? params.chest ?? params.pos;
    const avoidHeading = normalizeDropHeading(params.avoidHeading ?? ctx.tactical?.pose?.yaw ?? snap.yaw);
    const dropped = [];
    const finish = (reason, effects = 'confirmed') => {
      const freeSlots = helpers.countFreeSlots(snap), remaining = Math.max(0, targetFree - freeSlots);
      const sealFailed = typeof reason === 'string' && reason.startsWith('seal_failed');
      const needsEscalate = effects === 'unknown' || remaining > 0 || sealFailed;
      return helpers.buildReceipt({
        status: needsEscalate ? 'escalate' : 'ok',
        playbook: 'transfer', confirmed: Math.max(0, freeSlots - initialFree), remaining, effects,
        ...(needsEscalate && {
          reason: reason ?? 'insufficient_room_freed', decision: ['stash_into_chest', 'move_to_open_space'],
        }),
        checkpoint: { dropped, freeSlots }, stateSummary: helpers.summarizeState(snap),
      });
    };
    if (initialFree >= targetFree) return finish();
    if (chestPos) {
      const { playerSlots } = await mc.observe({ what: 'window' });
      const items = (playerSlots ?? []).filter((s) => s.slot >= 9 && s.slot <= 44 && s.count > 0 &&
        discardableBulk().has(s.name) && !keep.has(s.name)).slice(0, targetFree - initialFree)
        .map((s) => ({ item: s.name, count: s.count }));
      if (!items.length) return finish('no_stashable_surplus');
      const stashed = await run({ mode: 'stash', chestPos, items, keepItems: [...keep], strictCount: true, silent: true }, ctx);
      snap = await mc.observe({ what: 'state' });
      if (await readCapacity() === null) return helpers.failReceipt({ playbook: 'transfer', reason: 'capacity_unobserved', effects: stashed.effects, snap });
      return finish(stashed.reason, stashed.effects);
    }
    await helpers.narrate(ctx, 'transfer', '背包有点挤，我先把能腾的格子腾出来。', { silent: params.silent });
    const NATURAL_ROCK = new Set(['stone', 'deepslate', 'tuff', 'netherrack']);
    const UNSAFE_ADJ = new Set(['water', 'flowing_water', 'lava', 'flowing_lava', 'sand', 'red_sand', 'gravel']);
    const SEAL_BLOCKS = ['cobblestone', 'cobbled_deepslate', 'netherrack', 'dirt'];
    let tunnelBreakRemaining = Math.max(0, gathering?.maxBreakBudget ?? 0);
    let tunnelPlaceRemaining = Math.max(0, gathering?.maxPlaceBudget ?? 0);
    const canTunnelSeal = Boolean(
      gathering &&
      gathering.route !== 'safe' &&
      tunnelBreakRemaining >= 2 &&
      tunnelPlaceRemaining >= 1 &&
      typeof mc.dig === 'function' &&
      typeof mc.equip === 'function' &&
      typeof mc.use === 'function'
    );
    const tryTunnelSealDrop = async (protectedItems) => {
      if (!canTunnelSeal || !snap?.pos || tunnelBreakRemaining < 2 || tunnelPlaceRemaining < 1) return null;
      const sealItem = SEAL_BLOCKS.find((n) => !keep.has(n) && helpers.countItem(snap, n) >= 1);
      if (!sealItem) return null;
      const sealCnt = helpers.countItem(snap, sealItem);
      const hasOtherDiscardable = Object.entries(snap.inventory ?? {}).some(
        ([name, cnt]) => cnt > 0 && name !== sealItem && discardableBulk().has(name) && !keep.has(name),
      );
      if (!hasOtherDiscardable && sealCnt <= 1) return null;
      const fp = helpers.floorPos(snap.pos);
      const pocketY = fp.y + 1;
      if (pocketY < -64 || pocketY > 319) return null;
      const candidates = helpers.CARDINAL.map(([dx, dz]) => ({
        dx,
        dz,
        outer: { x: fp.x + dx, y: pocketY, z: fp.z + dz },
        inner: { x: fp.x + dx * 2, y: pocketY, z: fp.z + dz * 2 },
      }));
      const probe = new Map();
      const addP = (p) => probe.set(helpers.cellKey(p.x, p.y, p.z), p);
      for (const { outer, inner } of candidates) {
        for (const c of [outer, inner]) {
          addP(c);
          for (const [dx, dy, dz] of [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]]) {
            addP({ x: c.x + dx, y: c.y + dy, z: c.z + dz });
          }
        }
      }
      const obs = await mc.observe({ what: 'blocks', positions: [...probe.values()] }).catch(() => null);
      const bMap = new Map((obs?.blocks ?? []).map((b) => [helpers.cellKey(b.pos.x, b.pos.y, b.pos.z), b]));
      const chosen = candidates.find(({ outer, inner }) => {
        const bo = bMap.get(helpers.cellKey(outer.x, outer.y, outer.z));
        const bi = bMap.get(helpers.cellKey(inner.x, inner.y, inner.z));
        if (!bo || bo.state !== 'known' || !NATURAL_ROCK.has(bo.block)) return false;
        if (!bi || bi.state !== 'known' || !NATURAL_ROCK.has(bi.block)) return false;
        for (const c of [outer, inner]) {
          for (const [dx, dy, dz] of [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]]) {
            const nb = bMap.get(helpers.cellKey(c.x + dx, c.y + dy, c.z + dz));
            if (!nb || nb.state !== 'known' || UNSAFE_ADJ.has(nb.block)) return false;
          }
        }
        return true;
      });
      if (!chosen) return null;
      const { dx, dz, outer, inner } = chosen;
      const bo = bMap.get(helpers.cellKey(outer.x, outer.y, outer.z));
      const bi = bMap.get(helpers.cellKey(inner.x, inner.y, inner.z));
      const sealOuter = async () => {
        const eq = await mc.equip({ item: sealItem, destination: 'hand' });
        const eqProof = helpers.classifyReceipt(eq);
        if (eqProof.isUnknown || !helpers.confirmedOk(eq)) return eq;
        const placed = await mc.use({ via: 'block', held: sealItem, aim: { pos: outer }, want: { block: sealItem }, autoApproach: false });
        if (helpers.confirmedOk(placed)) tunnelPlaceRemaining = Math.max(0, tunnelPlaceRemaining - 1);
        return placed;
      };
      const d1 = await mc.dig({ pos: outer, expectedBlock: bo.block, collect: false, autoApproach: false });
      if (helpers.confirmedOk(d1)) tunnelBreakRemaining = Math.max(0, tunnelBreakRemaining - 1);
      if (helpers.classifyReceipt(d1).isUnknown || !helpers.confirmedOk(d1)) return d1;
      const d2 = await mc.dig({ pos: inner, expectedBlock: bi.block, collect: false, autoApproach: false });
      if (helpers.confirmedOk(d2)) tunnelBreakRemaining = Math.max(0, tunnelBreakRemaining - 1);
      if (helpers.classifyReceipt(d2).isUnknown) return d2;
      if (!helpers.confirmedOk(d2)) {
        const sealed = await sealOuter().catch(() => null);
        if (sealed && helpers.classifyReceipt(sealed).isUnknown) return sealed;
        if (!sealed || !helpers.confirmedOk(sealed)) {
          return {
            ...d2,
            status: 'partial',
            effects: 'partial',
            reason: sealed?.reason ? `seal_failed:${sealed.reason}` : 'seal_failed',
            sealed: false,
          };
        }
        return d2;
      }
      const dr = !hasOtherDiscardable && sealCnt <= 64
        ? await mc.drop({
            item: sealItem,
            count: sealCnt - 1,
            stepAway: false,
            avoidHeading: { x: -dx, z: -dz },
          })
        : await mc.drop({
            auto: true,
            stepAway: false,
            keepItems: hasOtherDiscardable && sealCnt <= 64
              ? [...new Set([...protectedItems, sealItem])]
              : protectedItems,
            avoidHeading: { x: -dx, z: -dz },
          });
      if (helpers.classifyReceipt(dr).isUnknown) return dr;
      const sealed = await sealOuter().catch(() => null);
      if (sealed && helpers.classifyReceipt(sealed).isUnknown) return sealed;
      if (!sealed || !helpers.confirmedOk(sealed)) {
        return {
          ...dr,
          status: 'partial',
          effects: 'partial',
          reason: sealed?.reason ? `seal_failed:${sealed.reason}` : 'seal_failed',
          sealed: false,
        };
      }
      return dr;
    };
    let reason, effects = 'confirmed';
    for (let i = 0; i < (params.maxDrops ?? Math.max(8, targetFree)); i++) {
      if (helpers.countFreeSlots(snap) >= targetFree || budget?.nearLimit?.(2, 4)) break;
      const protectedItems = [...new Set([...keep, ...Object.keys(snap.inventory ?? {}).filter((item) => !discardableBulk().has(item))])];
      let receipt = await mc.drop({ auto: true, stepAway: true, keepItems: protectedItems, ...(avoidHeading && { avoidHeading }) });
      if (canTunnelSeal && ['no_step_away_exit', 'drop_bounced_back', 'step_away_failed'].includes(receipt?.reason)) {
        const sealed = await tryTunnelSealDrop(protectedItems);
        if (sealed) receipt = sealed;
      }
      const proof = helpers.classifyReceipt(receipt);
      if (proof.isUnknown) return finish('unconfirmed_effect', 'unknown');
      if (proof.isPartial) effects = 'partial';
      reason = receipt?.reason;
      if (proof.isNotSent || !(receipt?.count > 0)) break;
      dropped.push({ item: receipt.item, count: receipt.count });
      snap = await mc.observe({ what: 'state' });
      if (await readCapacity() === null) return helpers.failReceipt({ playbook: 'transfer', reason: 'capacity_unobserved', effects, snap });
      // A proved debit with failed retreat is never a reason to toss again.
      if (!helpers.confirmedOk(receipt) || receipt.steppedAway === false) break;
    }
    return finish(reason, effects);
  }

  if (mode === 'give') {
    const player = params.toPlayer ?? params.player;
    const { wantedMap: outstanding } = normalizeWantedItems(params, 'give', snap, helpers);
    const entries = Object.entries(outstanding).filter(([, q]) => q > 0);
    if (!player || entries.length === 0) {
      return helpers.buildReceipt({
        status: 'escalate',
        playbook: 'transfer',
        reason: 'missing_player_or_item',
        decision: ['provide_player_and_item'],
        stateSummary: helpers.summarizeState(snap),
      });
    }
    const players = await mc.find({ kind: 'entities', category: 'player', username: player, radius: 48, limit: 1 });
    const targetPlayer = players.find((p) => (p.username ?? p.name) === player);
    if (!targetPlayer) {
      return helpers.buildReceipt({
        status: 'escalate',
        playbook: 'transfer',
        reason: 'player_not_visible',
        remaining: sumOutstanding(outstanding),
        decision: ['move_closer_to_player', 'confirm_player_name'],
        stateSummary: helpers.summarizeState(snap),
      });
    }
    if ((targetPlayer.distance ?? 99) > 4.5) {
      const mv = await helpers.moveSafeOrThroughDoor(targetPlayer.pos ?? { x: 0, y: 64, z: 0 }, {
        entityId: targetPlayer.id,
        range: 2.5,
        timeoutMs: 15_000,
        snap,
      });
      if (helpers.classifyReceipt(mv).isUnknown) {
        return helpers.buildReceipt({
          status: 'escalate',
          playbook: 'transfer',
          reason: 'unconfirmed_effect', effects: 'unknown',
          remaining: sumOutstanding(outstanding),
          stateSummary: helpers.summarizeState(await mc.observe({ what: 'state' })),
        });
      }
      if (!mv?.reached) {
        return helpers.buildReceipt({
          status: 'escalate',
          playbook: 'transfer',
          reason: mv?.reason ?? 'no_path',
          remaining: sumOutstanding(outstanding),
          decision: ['ask_player_to_approach'],
          stateSummary: helpers.summarizeState(await mc.observe({ what: 'state' })),
        });
      }
      if (mv?.pos) snap = { ...snap, pos: mv.pos };
      else snap = await mc.observe({ what: 'state' });
    }
    const keepSet = new Set(
      Array.isArray(params.keepItems) ? params.keepItems.filter((item) => typeof item === 'string' && item.length > 0) : []
    );
    let givenTotal = 0;
    const givenByItem = Object.create(null);
    let lastBlocker = null, effects = 'confirmed';
    for (const [item] of entries) {
      if (keepSet.has(item) && params.allowKeepItem !== true) {
        lastBlocker = 'keep_item_protected';
        continue;
      }
      while (outstanding[item] > 0) {
        if (budget?.nearLimit?.(2, 4)) {
          return helpers.buildReceipt({
            status: 'checkpoint',
            playbook: 'transfer',
            confirmed: givenTotal,
            ...(Object.keys(givenByItem).length > 0 && { confirmedByItem: { ...givenByItem } }),
            thrown: givenTotal,
            delivered: 'unverified_pickup',
            recipientCollected: false,
            remaining: sumOutstanding(outstanding),
            reason: 'budget_slice',
            stateSummary: helpers.summarizeState(snap),
          });
        }
        const win = await mc.observe({ what: 'window' }).catch(() => null);
        const matchingSlot = (win?.playerSlots ?? []).find(
          (s) => s && s.slot >= 9 && s.slot <= 44 && s.name === item && s.count > 0
        );
        let dropArgs;
        if (matchingSlot) {
          const dropQty = Math.min(64, matchingSlot.count, outstanding[item]);
          dropArgs = {
            slot: matchingSlot.slot,
            item,
            count: dropQty,
            toPlayer: player,
            ...(params.allowKeepItem === true ? { allowKeepItem: true } : {}),
          };
        } else {
          const owned = helpers.countItem(snap, item);
          if (owned < 1) break;
          const dropQty = Math.min(64, owned, outstanding[item]);
          dropArgs = {
            item,
            count: dropQty,
            toPlayer: player,
            ...(params.allowKeepItem === true ? { allowKeepItem: true } : {}),
          };
        }
        const res = await mc.drop(dropArgs);
        if (helpers.classifyReceipt(res).isUnknown) {
          return helpers.buildReceipt({
            status: 'escalate',
            playbook: 'transfer',
            reason: 'unconfirmed_effect', effects: 'unknown',
            confirmed: givenTotal,
            ...(Object.keys(givenByItem).length > 0 && { confirmedByItem: { ...givenByItem } }),
            thrown: givenTotal,
            delivered: 'unverified_pickup',
            recipientCollected: false,
            remaining: sumOutstanding(outstanding),
            stateSummary: helpers.summarizeState(await mc.observe({ what: 'state' })),
          });
        }
        const proof = helpers.classifyReceipt(res);
        if (proof.isPartial) effects = 'partial';
        const droppedQty = proof.isNotSent ? 0 : Math.min(dropArgs.count, res?.count ?? 0);
        if (droppedQty <= 0) {
          return helpers.buildReceipt({
            status: 'escalate',
            playbook: 'transfer',
            reason: res?.reason ?? 'drop_failed', effects,
            confirmed: givenTotal,
            ...(Object.keys(givenByItem).length > 0 && { confirmedByItem: { ...givenByItem } }),
            thrown: givenTotal,
            delivered: 'unverified_pickup',
            recipientCollected: false,
            remaining: sumOutstanding(outstanding),
            stateSummary: helpers.summarizeState(await mc.observe({ what: 'state' })),
          });
        }
        givenTotal += droppedQty;
        givenByItem[item] = (givenByItem[item] ?? 0) + droppedQty;
        outstanding[item] = Math.max(0, outstanding[item] - droppedQty);
        snap = await mc.observe({ what: 'state' });
      }
    }

    // mc.drop confirms the throw, but the script surface does not identify the collector.
    const remaining = sumOutstanding(outstanding);
    return helpers.buildReceipt({
      status: remaining === 0 ? 'ok' : 'escalate',
      playbook: 'transfer',
      confirmed: givenTotal, effects,
      ...(Object.keys(givenByItem).length > 0 && { confirmedByItem: { ...givenByItem } }),
      thrown: givenTotal,
      delivered: 'unverified_pickup',
      recipientCollected: false,
      remaining,
      ...(remaining > 0 && {
        reason: lastBlocker ?? (givenTotal === 0 ? 'missing_item' : 'partial_transfer'),
        decision: [lastBlocker === 'keep_item_protected' ? 'remove_from_keep_items' : 'gather_item_first'],
      }),
      stateSummary: helpers.summarizeState(snap),
    });
  }

  const isSort = mode === 'sort', restock = mode === 'restock';
  const isFetch = mode === 'fetch' || restock;
  const isStash = mode === 'stash' || isSort;
  if (!isFetch && !isStash) {
    return helpers.buildReceipt({
      status: 'escalate',
      playbook: 'transfer',
      reason: 'unsupported_mode',
      stateSummary: helpers.summarizeState(snap),
    });
  }

  const { wantedMap, flexibleItems } = normalizeWantedItems(params, isSort ? 'stash' : mode, snap, helpers);
  const strictCount = restock || params.strictCount === true;
  const categories = params.categories ?? {};
  const routed = isSort || Object.keys(categories).length > 0;
  const policyKeep = Array.isArray(ctx?.runtimeCtx?.policy?.keepItems) ? ctx.runtimeCtx.policy.keepItems : [];
  const keepSet = new Set([...policyKeep, ...(params.keepItems ?? [])]);
  const explicitCatItems = new Set(Object.values(categories).flatMap((rule) => Array.isArray(rule?.items) ? rule.items : []));
  const isProtectedSortKit = (name) => {
    if (explicitCatItems.has(name)) return false;
    return /_(?:helmet|chestplate|leggings|boots|sword|pickaxe|axe|shovel|hoe|bed|shulker_box)$/.test(name) ||
      name === 'shield' || name === 'bow' || name === 'crossbow' || name === 'trident' ||
      name === 'shears' || name === 'flint_and_steel' || name === 'totem_of_undying' ||
      name === 'torch' || name === 'soul_torch' || name === 'bucket' || name.endsWith('_bucket') ||
      name === 'shulker_box' || name === 'crafting_table' || name === 'furnace';
  };
  const classify = (item) => sortCategory(item, helpers.catalog, categories);
  if (isSort && !params.item && !params.items) {
    const { playerSlots } = await mc.observe({ what: 'window' });
    for (const { name, count, slot } of playerSlots) {
      if (name && count > 0 && slot >= 9 && slot <= 44 && !keepSet.has(name) && !isProtectedSortKit(name)) {
        wantedMap[name] = (wantedMap[name] ?? 0) + count;
      }
    }
  }
  const stockTarget = restock ? { ...wantedMap } : null;
  if (restock) {
    for (const [item, count] of Object.entries(stockTarget)) wantedMap[item] = Math.max(0, count - helpers.countItem(snap, item));
  }
  const stockReceipt = () => {
    const confirmedByItem = Object.fromEntries(Object.entries(stockTarget).map(([item, count]) => [item, Math.min(count, helpers.countItem(snap, item))]));
    return { confirmed: sumOutstanding(confirmedByItem), confirmedByItem, stock: { ...confirmedByItem } };
  };
  if (restock && sumOutstanding(wantedMap) === 0) {
    return { status: 'ok', playbook: 'transfer', remaining: 0, ...stockReceipt(), moved: 0 };
  }
  if (Object.keys(wantedMap).length === 0) {
    return helpers.buildReceipt({
      status: isSort ? 'ok' : 'escalate',
      playbook: 'transfer',
      ...(isSort
        ? { reason: 'already_satisfied', remaining: 0, confirmed: 0 }
        : { reason: 'missing_item', decision: ['specify_items_to_transfer'] }),
      stateSummary: helpers.summarizeState(snap),
    });
  }

  const searchRadius = params.radius ?? 16;
  const explicitChestPos = params.chestPos ?? params.pos ?? params.chest ?? null;
  const candidateChests = [];
  const skipPartnerKeys = new Set();
  const visitedCanonicalKeys = new Set();
  const chestByCategory = {};
  const pinned = (pos) => {
    const p = helpers.floorPos(pos), key = helpers.keyOf(p);
    return { pos: p, key, block: 'chest', partnerPos: null, canonicalKey: key };
  };

  if (explicitChestPos && !routed) {
    candidateChests.push(pinned(explicitChestPos));
  } else {
    const pins = [...Object.values(categories).map((rule) => rule.pos), explicitChestPos].filter(Boolean);
    for (const pos of pins) {
      const entry = pinned(pos);
      if (!candidateChests.some((c) => c.key === entry.key)) candidateChests.push(entry);
    }
    const { entries: rawList } = await helpers.discoverStorageContainers(mc, {
      snap,
      radius: searchRadius,
      limit: 12,
    });

    const neededStashStacks = isStash
      ? Math.max(
          1,
          Object.entries(wantedMap).reduce(
            (sum, [itemName, qty]) => sum + Math.ceil(qty / helpers.catalog.maxStackSizeFor(itemName)),
            0
          )
        )
      : 1;

    const scoreChest = (entry) => {
      const mem = entry.mem;
      if (routed && mem && !mem.stale) {
        const home = chestTitle(mem.title);
        const pending = Object.keys(wantedMap).filter((item) => wantedMap[item] > 0).map(classify);
        if (pending.some((category) => chestTitle(categories[category]?.label ?? category) === home)) return { tier: -2, secondary: entry.distance };
        if (mem.items?.some((it) => pending.includes(classify(it.name)))) return { tier: -1, secondary: entry.distance };
      }
      if (isFetch) {
        if (mem && Array.isArray(mem.items)) {
          const usefulQty = mem.items.reduce((sum, it) => {
            const need = wantedMap[it.name] ?? 0;
            return sum + (need > 0 ? Math.min(need, it.count ?? 1) : 0);
          }, 0);
          if (usefulQty > 0) return { tier: 0, secondary: entry.distance * 0.5 - usefulQty };
          if (!mem.stale) return { tier: 2, secondary: entry.distance };
        }
        return { tier: 1, secondary: entry.distance };
      }
      // isStash: prefer nearby storage chests with enough free slots
      if (mem && Array.isArray(mem.items)) {
        const cap = Number.isInteger(mem.slotCount) && mem.slotCount > 0
          ? mem.slotCount
          : (mem.partnerPos ? 54 : 27);
        const freeEst = Math.max(0, cap - mem.items.length);
        if (freeEst > 0) {
          const usefulFree = Math.min(freeEst, neededStashStacks);
          return { tier: 0, secondary: entry.distance * 0.5 - usefulFree - freeEst * 0.01 };
        }
        if (!mem.stale) return { tier: 2, secondary: entry.distance };
      }
      return { tier: 1, secondary: entry.distance };
    };

    rawList.sort((a, b) => {
      const sa = scoreChest(a);
      const sb = scoreChest(b);
      if (sa.tier !== sb.tier) return sa.tier - sb.tier;
      if (sa.secondary !== sb.secondary) return sa.secondary - sb.secondary;
      if (a.distance !== b.distance) return a.distance - b.distance;
      return (b.isPrimaryRemembered ? 1 : 0) - (a.isPrimaryRemembered ? 1 : 0);
    });
    candidateChests.push(...rawList.filter((entry) => !candidateChests.some((c) => c.key === entry.key)).slice(0, 8));
  }

  if (candidateChests.length === 0) {
    return helpers.buildReceipt({
      status: 'escalate',
      playbook: 'transfer',
      reason: 'no_container_found',
      remaining: sumOutstanding(wantedMap),
      decision: ['place_chest_nearby', 'provide_chest_pos'],
      stateSummary: helpers.summarizeState(snap),
    });
  }

  const fetchedByItem = Object.create(null);
  const confirmedByItem = Object.create(null);
  let transferred = 0;
  let lastMoveError = null;
  let unconfirmed = false;
  let unconfirmedReason = null, windowFailure = null, effects = 'confirmed', stopTransfer = false;
  let chestsTried = 0;

  for (const cand of candidateChests) {
    if (sumOutstanding(wantedMap) === 0 || unconfirmed || stopTransfer || budget?.nearLimit?.(4, 6)) break;
    const ck = cand.key ?? helpers.cellKey(cand.pos.x, cand.pos.y, cand.pos.z);
    if (skipPartnerKeys.has(ck)) continue;
    if (cand.canonicalKey && visitedCanonicalKeys.has(cand.canonicalKey)) continue;

    const winRes = await helpers.withContainerWindow(
      cand.pos,
      {
        snap,
        maxDist: 3.8,
        approachRange: 3,
        route: 'safe',
        acceptFamilies: helpers.STORAGE_WINDOW_FAMILIES,
        onOpened: () => { chestsTried++; },
      },
      async (win, { opened, fenceArgs }) => {
        const invStart = Number.isInteger(win.inventoryStart) && win.inventoryStart > 0
          ? win.inventoryStart
          : (win.isPlayerInventory ? 9 : (Number.isInteger(win.slotCount) && win.slotCount > 36 ? win.slotCount - 36 : 27));
        const partnerPos = await helpers.resolveExactPartnerPos(
          mc,
          cand.pos,
          invStart,
          cand.block,
          cand.partnerPos ?? null,
          opened,
          win
        );
        visitedCanonicalKeys.add(helpers.canonicalChestKey(cand.pos, partnerPos));
        if (partnerPos) {
          skipPartnerKeys.add(helpers.cellKey(partnerPos.x, partnerPos.y, partnerPos.z));
        } else if (cand.partnerPos) {
          const stalePk = helpers.cellKey(cand.partnerPos.x, cand.partnerPos.y, cand.partnerPos.z);
          for (const other of candidateChests) {
            if (other.key === stalePk) {
              other.partnerPos = null;
              other.canonicalKey = other.key;
            }
          }
        }

        const sameChest = (pos) => pos && (helpers.keyOf(pos) === ck || (partnerPos && helpers.keyOf(pos) === helpers.keyOf(partnerPos)));
        const liveTitle = routed ? chestTitle(win.title ?? opened?.window?.title) : '';
        let implicitCategory = null;
        if (isSort) {
          const existing = new Set((win.containerSlots ?? []).filter((s) => s.count > 0).map((s) => classify(s.name)));
          const reserved = Object.values(categories).some((rule) => sameChest(rule.pos) || (rule.label && chestTitle(rule.label) === liveTitle));
          if (!reserved) {
            const pending = Object.keys(wantedMap).filter((item) => wantedMap[item] > 0 && !categories[classify(item)]?.pos && !categories[classify(item)]?.label).map(classify);
            implicitCategory = pending.find((category) => category === liveTitle) ??
              (existing.size === 1 ? pending.find((category) => existing.has(category)) : null) ??
              (!existing.size && DEFAULT_STORAGE_TITLES.has(liveTitle)
                ? (pending.find((category) => !chestByCategory[category]) ?? pending[0]) : null);
          }
        }
        const acceptItem = (item) => {
          if (!routed) return true;
          const category = classify(item), { pos, label } = categories[category] ?? {};
          if (pos || label) return (!pos || sameChest(pos)) && (!label || chestTitle(label) === liveTitle);
          if (explicitChestPos) return sameChest(explicitChestPos);
          return !isSort || category === implicitCategory;
        };

        const toWinSlot = (slot) => helpers.playerWindowSlot(slot, invStart);
        const blockedDest = new Set();
        let chestPartial = false;

        const minDest = isStash ? 0 : invStart, maxDest = isStash ? invStart : invStart + 36;
        const applySlotTransfer = async ({ fromSlot, destSlot, sourceLeft, itemName, sourceItem, moveQty, usedMap, cur }) => {
          const fullFits = !win.isPlayerInventory && invStart >= 27 && wantedMap[itemName] >= sourceLeft &&
            helpers.windowCapacityFor(usedMap, minDest, maxDest, sourceItem, blockedDest) >= sourceLeft;
          const mv = await mc.window(fullFits
            ? { action: 'quickMove', slot: fromSlot, ...fenceArgs }
            : { action: 'move', from: fromSlot, to: destSlot, count: moveQty, ...fenceArgs });
          const proof = helpers.classifyReceipt(mv);
          if (proof.isUnknown) {
            unconfirmed = true;
            unconfirmedReason = helpers.mutationReason(mv);
            return -1;
          }
          if (!proof.isNotSent && (mv?.status === 'ok' || mv?.status === 'partial')) {
            const moved = helpers.extractWindowMovedCount(mv, fromSlot, sourceLeft, destSlot, {
              invStart, direction: isStash ? 'to_container' : 'to_player', itemName, sourceItem,
            });
            chestPartial = proof.isPartial || mv.status === 'partial';
            if (chestPartial) {
              effects = 'partial';
              lastMoveError = mv.reason ?? 'window_move_partial';
            }
            if (moved <= 0) {
              if (mv.changedSlots?.length) {
                stopTransfer = true;
                lastMoveError = 'window_move_unreconciled';
              }
              return 0;
            }
            transferred += moved;
            confirmedByItem[itemName] = (confirmedByItem[itemName] ?? 0) + moved;
            if (routed) chestByCategory[classify(itemName)] = cand.pos;
            wantedMap[itemName] = Math.max(0, wantedMap[itemName] - moved);
            if (isFetch) fetchedByItem[itemName] = (fetchedByItem[itemName] ?? 0) + moved;
            if (!helpers.applyWindowDeltas(usedMap, minDest, maxDest, mv)) {
              if (fullFits) {
                // Count-only legacy receipt: learned the debit, not its destination slots.
                const fresh = await mc.observe({ what: 'window' });
                usedMap.clear();
                for (const slot of (isStash ? fresh?.containerSlots : fresh?.playerSlots) ?? []) {
                  if (!isStash && (slot.slot < 9 || slot.slot > 44)) continue;
                  usedMap.set(isStash ? slot.slot : helpers.playerWindowSlot(slot, invStart), { ...slot });
                }
              } else usedMap.set(destSlot, { ...sourceItem, count: (cur?.count ?? 0) + moved });
            }
            return moved;
          }
          if (mv?.reason === 'target_slot_full') {
            blockedDest.add(`${destSlot}:${(sourceItem && helpers.itemVariantSig?.(sourceItem)) || itemName}`);
            return null;
          }
          lastMoveError = mv?.reason ?? 'window_move_failed';
          return 0;
        };

        if (isStash) {
          const containerCapacity = invStart;
          const usedContainer = new Map((win.containerSlots ?? []).map((s) => [s.slot, { ...s }]));
          for (const pSlot of (win.playerSlots ?? [])) {
            if (pSlot.slot < 9 || pSlot.slot > 44 || pSlot.count <= 0) continue;
            if (keepSet.has(pSlot.name) || !acceptItem(pSlot.name)) continue;
            let sourceLeft = pSlot.count;
            const stackLimit = pSlot.stackSize ?? pSlot.maxStackSize ?? helpers.catalog.maxStackSizeFor(pSlot.name);
            while (sourceLeft > 0 && (wantedMap[pSlot.name] ?? 0) > 0) {
              if (budget?.nearLimit?.(2, 4)) break;
              const destSlot = helpers.findWindowDestSlot(usedContainer, 0, containerCapacity, pSlot, stackLimit, blockedDest);
              if (destSlot < 0) break;
              const cur = usedContainer.get(destSlot);
              const destLimit = cur?.stackSize ?? cur?.maxStackSize ?? stackLimit;
              const room = cur ? Math.max(0, destLimit - cur.count) : destLimit;
              if (room <= 0) {
                blockedDest.add(`${destSlot}:${helpers.itemVariantSig?.(pSlot) || pSlot.name}`);
                continue;
              }
              const moveQty = Math.min(sourceLeft, wantedMap[pSlot.name], room, 64);
              if (moveQty <= 0) break;
              const moved = await applySlotTransfer({
                fromSlot: toWinSlot(pSlot),
                destSlot,
                sourceLeft,
                itemName: pSlot.name,
                sourceItem: pSlot,
                moveQty,
                usedMap: usedContainer,
                cur,
              });
              if (moved === null) continue;
              if (moved <= 0) break;
              sourceLeft -= moved;
              if (chestPartial) break;
            }
            if (unconfirmed || chestPartial || stopTransfer) break;
          }
        } else if (isFetch) {
          const usedPlayer = new Map(
            (win.playerSlots ?? []).filter((s) => s.slot >= 9 && s.slot <= 44).map((s) => [toWinSlot(s), { ...s }])
          );
          for (const cSlot of (win.containerSlots ?? [])) {
            if (cSlot.count <= 0 || !acceptItem(cSlot.name)) continue;
            let sourceLeft = cSlot.count;
            const stackLimit = cSlot.stackSize ?? cSlot.maxStackSize ?? helpers.catalog.maxStackSizeFor(cSlot.name);
            while (sourceLeft > 0 && (wantedMap[cSlot.name] ?? 0) > 0) {
              if (budget?.nearLimit?.(2, 4)) break;
              const destSlot = helpers.findWindowDestSlot(usedPlayer, invStart, invStart + 36, cSlot, stackLimit, blockedDest);
              if (destSlot < 0) break;
              const cur = usedPlayer.get(destSlot);
              const destLimit = cur?.stackSize ?? cur?.maxStackSize ?? stackLimit;
              const room = cur ? Math.max(0, destLimit - cur.count) : destLimit;
              if (room <= 0) {
                blockedDest.add(`${destSlot}:${helpers.itemVariantSig?.(cSlot) || cSlot.name}`);
                continue;
              }
              const moveQty = Math.min(sourceLeft, wantedMap[cSlot.name], room, 64);
              if (moveQty <= 0) break;
              const moved = await applySlotTransfer({
                fromSlot: cSlot.slot,
                destSlot,
                sourceLeft,
                itemName: cSlot.name,
                sourceItem: cSlot,
                moveQty,
                usedMap: usedPlayer,
                cur,
              });
              if (moved === null) continue;
              if (moved <= 0) break;
              sourceLeft -= moved;
              if (chestPartial) break;
            }
            if (unconfirmed || chestPartial || stopTransfer) break;
          }
        }
      }
    );

    if (winRes.fatal) {
      const proof = helpers.classifyReceipt({ ...winRes, effects: winRes.effects ?? 'unknown' });
      if (proof.isUnknown) {
        unconfirmed = true;
        unconfirmedReason ??= winRes.reason;
      } else {
        if (proof.isPartial) effects = 'partial';
        windowFailure = winRes.reason ?? 'window_open_failed';
      }
      break;
    }
    if (winRes.closeUnconfirmed) {
      unconfirmed = true;
      unconfirmedReason = unconfirmedReason ?? (winRes.closeReason ?? 'window_close_unconfirmed');
      snap = await mc.observe({ what: 'state' }).catch(() => snap);
      break;
    }
    if (winRes.closeBlocked || winRes.reason === 'window_mismatch') {
      return helpers.buildReceipt({
        status: 'escalate',
        playbook: 'transfer',
        reason: winRes.closeReason ?? 'window_mismatch', effects,
        confirmed: transferred,
        ...(Object.keys(confirmedByItem).length > 0 && { confirmedByItem: { ...confirmedByItem } }),
        remaining: sumOutstanding(wantedMap),
        decision: ['reopen_container_window'],
        stateSummary: helpers.summarizeState(await mc.observe({ what: 'state' })),
      });
    }
    if (!winRes.ok) {
      lastMoveError = winRes.reason ?? 'window_open_failed';
      continue;
    }

    snap = await mc.observe({ what: 'state' });
  }

  // For bare-string fetch without strictCount, having fetched >= 1 satisfies wantedAll.
  if (isFetch && !strictCount) {
    for (const itemName of flexibleItems) {
      if ((fetchedByItem[itemName] ?? 0) >= 1) {
        wantedMap[itemName] = 0;
      }
    }
  }

  const remaining = sumOutstanding(wantedMap);
  if (unconfirmed) {
    return helpers.buildReceipt({
      status: 'escalate',
      playbook: 'transfer',
      reason: unconfirmedReason ?? 'unconfirmed_effect',
      effects: 'unknown',
      confirmed: transferred,
      ...(Object.keys(confirmedByItem).length > 0 && { confirmedByItem: { ...confirmedByItem } }),
      remaining,
      stateSummary: helpers.summarizeState(snap),
    });
  }
  return { ...helpers.buildReceipt({
    status: remaining === 0 && !windowFailure ? 'ok' : 'escalate',
    playbook: 'transfer',
    confirmed: transferred, effects,
    ...(Object.keys(confirmedByItem).length > 0 && { confirmedByItem: { ...confirmedByItem } }),
    remaining,
    ...((remaining > 0 || windowFailure) && {
      reason: windowFailure ?? lastMoveError ?? (chestsTried === 0 ? 'no_path' : transferred === 0 ? 'items_not_transferred' : 'partial_transfer'),
      decision: ['inspect_container_slots'],
    }),
    stateSummary: helpers.summarizeState(snap),
  }), ...(routed && { chestByCategory }),
    ...(restock && { ...stockReceipt(), moved: transferred, movedByItem: { ...confirmedByItem } }),
  };
}
