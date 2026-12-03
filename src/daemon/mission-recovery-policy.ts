import {
  KNOWN_SAFE_FOODS,
  LIMITS,
  SURVIVAL_RULES_1201,
  tryNormalizeAvoidHeading,
} from '../contracts/index.js';
import { classifyDiagnosticRow, readDiagnosticRows } from '../runner/index.js';
import { RISKY_FOODS } from '../body/survival/food-catalog.js';
import { byteLen, clipStr, cloneJsonSafe, sumConfirmedNumbers } from './mission-objective-accounting.js';

export const DEFAULT_FOOD_MIN_HEALTH = 12;
export const DEFAULT_FOOD_MIN_LEVEL = 12;
export const DEFAULT_MAX_SEGMENTS = 12;
export const DEFAULT_MAX_SUSTAIN_TOOL_SEGMENTS = 2;
export const ESCALATION_MAX_BYTES = 1024;
export const BOOK_STATE_MAX_BYTES = 1024;

export const PHYSICAL_PLAYBOOKS = new Set(['gather', 'travel', 'produce', 'place', 'tend']);
export const DIAMOND_TOOL_TARGETS = new Set(['obsidian', 'crying_obsidian', 'ancient_debris']);
export const TOOL_TIER_NAMES = Object.freeze({
  wood: 1,
  wooden: 1,
  gold: 1,
  golden: 1,
  stone: 2,
  iron: 3,
  diamond: 4,
  netherite: 5,
});

export const FOOD_BLOCK_REASONS = new Set(['low_food', 'low_health', 'hungry', 'starving', 'need_food', 'food_low']);
export const ROOM_BLOCK_REASONS = new Set(['inventory_full', 'bag_full', 'no_space', 'make_room', 'need_room']);
export const TOOL_BLOCK_REASONS = new Set(['needs_tool', 'tool_broken', 'tool_depleted', 'no_tool', 'missing_tool', 'pickaxe_tier']);
export const UNRECOVERABLE_REASONS = new Set([
  'protected_region',
  'policy_denied',
  'diamond_craft_requires_approval',
  'cross_dimension_forbidden',
  'player_protected',
  'cheat_disabled',
  'unbreakable',
  'bed_unsafe_dimension',
  'owner_halt_unacknowledged',
]);

export function appendBoundedStdout(acc: string, chunk: any, limit: number = LIMITS.STDOUT_MAX_CHARS): { stdout: string; omitted: number } {
  if (typeof chunk !== 'string' || !chunk.length) return { stdout: acc, omitted: 0 };
  const room = Math.max(0, limit - acc.length);
  const added = chunk.slice(0, room);
  return {
    stdout: acc + added,
    omitted: chunk.length - added.length,
  };
}

export function appendSegmentDiagnostics(ledger: any, segment: any, reasonCounts: Record<string, number>): { hasDiagnostic: boolean; hasHardDiagnostic: boolean; hasSoftDiagnostic: boolean } {
  let hasDiagnostic=false, hasHardDiagnostic=false, hasSoftDiagnostic=false;
  const counts=segment.progress?.diagnostic_reasons;
  const addCount=(key: string, n: any)=>{ reasonCounts[key]=(reasonCounts[key] ?? 0)+n; };
  if (counts) for (const [key,n] of Object.entries(counts)) addCount(key,n);
  for (const row of readDiagnosticRows(segment)) {
    const classification=classifyDiagnosticRow(row), isClean=classification==='clean';
    hasDiagnostic ||= !isClean;
    hasHardDiagnostic ||= classification==='hard';
    hasSoftDiagnostic ||= classification==='soft';
    if (!counts && classification==='soft') {
      if (row.reason) addCount(row.id+':'+row.reason,row.calls ?? 1);
      for (const [reason,n] of Object.entries(row.recovered_blocked ?? {})) {
        addCount(reason.includes(':') ? reason : row.id+':'+reason,n);
      }
    }
    ledger.add(row,isClean ? JSON.stringify(row) : null,{isClean,classification});
  }
  return { hasDiagnostic, hasHardDiagnostic, hasSoftDiagnostic };
}

export function hasAuthorizedFood(snapshot: any, toolSnap: any, policy: any): boolean {
  if (policy?.allowFood === false) return false;
  if (toolSnap?.food && Number.isFinite(toolSnap.food.safeCount)) {
    return toolSnap.food.safeCount > 0;
  }
  const inv = snapshot?.inventory;
  if (!inv || typeof inv !== 'object') return false;
  for (const [name, count] of Object.entries(inv)) {
    if (!Number.isFinite(count) || (count as number) <= 0) continue;
    if (RISKY_FOODS.has(name)) continue;
    if (KNOWN_SAFE_FOODS.has(name)) return true;
  }
  return false;
}

export function resolveAvoidHeading(ret: any, snapshot: any): any {
  const candidates: any[] = [];
  if (ret && typeof ret === 'object') {
    if (ret.avoidHeading !== undefined) candidates.push(ret.avoidHeading);
    if (ret.workHeading !== undefined) candidates.push(ret.workHeading);
    if (ret.checkpoint?.avoidHeading !== undefined) candidates.push(ret.checkpoint.avoidHeading);
  }
  if (Number.isFinite(snapshot?.yaw)) {
    candidates.push(snapshot.yaw);
  }
  for (const candidate of candidates) {
    const normalized = tryNormalizeAvoidHeading(candidate);
    if (normalized !== undefined) return normalized;
  }
  return undefined;
}

export function isRoomAcquiringPlaybook(playbook: string, params: any): boolean {
  return (
    playbook === 'gather' ||
    playbook === 'tend' ||
    playbook === 'produce' ||
    (playbook === 'transfer' && params?.mode === 'fetch')
  );
}

export function sanitizeBookState(raw: any, prev: any = null): Record<string, any> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return prev ?? undefined;
  const out: Record<string, any> = {};

  const clusters: string[] = [];
  const clusterSeen = new Set<string>();
  const addCluster = (v: any) => {
    if (typeof v !== 'string' && typeof v !== 'number') return;
    const s = clipStr(String(v), 32);
    if (!s || clusterSeen.has(s)) return;
    clusterSeen.add(s);
    clusters.push(s);
  };
  if (Array.isArray(prev?.failedClusters)) prev.failedClusters.forEach(addCluster);
  if (Array.isArray(raw.failedClusters)) raw.failedClusters.forEach(addCluster);
  if (clusters.length > 0) out.failedClusters = clusters.slice(-32);

  const dropIds: Array<number | string> = [];
  const dropSeen = new Set<string>();
  const addDrop = (v: any) => {
    const val = typeof v === 'number' && Number.isSafeInteger(v)
      ? v
      : (typeof v === 'string' && v.length > 0 ? clipStr(v, 32) : null);
    if (val === null) return;
    const k = String(val);
    if (dropSeen.has(k)) return;
    dropSeen.add(k);
    dropIds.push(val);
  };
  if (Array.isArray(prev?.failedDropIds)) prev.failedDropIds.forEach(addDrop);
  if (Array.isArray(raw.failedDropIds)) raw.failedDropIds.forEach(addDrop);
  if (dropIds.length > 0) out.failedDropIds = dropIds.slice(-32);

  const prevUsed = typeof prev?.blocksBrokenUsed === 'number' && Number.isFinite(prev.blocksBrokenUsed) && prev.blocksBrokenUsed >= 0
    ? Math.floor(prev.blocksBrokenUsed)
    : 0;
  const rawUsedVal = raw.blocksBrokenUsed !== undefined ? raw.blocksBrokenUsed : raw.blocksBroken;
  const hasRawUsed = typeof rawUsedVal === 'number' && Number.isFinite(rawUsedVal) && rawUsedVal >= 0;
  if (hasRawUsed || prev?.blocksBrokenUsed !== undefined) {
    out.blocksBrokenUsed = Math.max(prevUsed, hasRawUsed ? Math.floor(rawUsedVal) : 0);
  }
  const inventoryBaseline = prev?.inventoryBaseline ?? raw.inventoryBaseline;
  if (Number.isSafeInteger(inventoryBaseline) && inventoryBaseline >= 0) out.inventoryBaseline = inventoryBaseline;
  const placed = Math.max(prev?.blocksPlacedUsed ?? 0, raw.blocksPlacedUsed ?? 0);
  if (Number.isSafeInteger(placed) && placed > 0) out.blocksPlacedUsed = placed;
  const quotaBaseline = prev?.quotaBaseline ?? raw.quotaBaseline;
  if (quotaBaseline && typeof quotaBaseline === 'object') {
    out.quotaBaseline = Object.fromEntries(Object.entries(quotaBaseline)
      .filter(([item,count])=>/^[a-z0-9_]{1,64}$/.test(item) && Number.isSafeInteger(count) && (count as number)>=0).slice(0,16));
  }

  if (Object.keys(out).length === 0) return prev ?? undefined;

  while (byteLen(out) > BOOK_STATE_MAX_BYTES) {
    const cLen = out.failedClusters?.length ?? 0;
    const dLen = out.failedDropIds?.length ?? 0;
    if (cLen >= dLen && cLen > 0) {
      out.failedClusters.shift();
      if (out.failedClusters.length === 0) delete out.failedClusters;
    } else if (dLen > 0) {
      out.failedDropIds.shift();
      if (out.failedDropIds.length === 0) delete out.failedDropIds;
    } else {
      break;
    }
  }
  return byteLen(out) <= BOOK_STATE_MAX_BYTES ? out : undefined;
}

export function extractMinToolTier(ret: any): number | undefined {
  if (!ret || typeof ret !== 'object') return undefined;
  const raw = ret.minToolTier;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase();
    if (Object.hasOwn(TOOL_TIER_NAMES, key)) return (TOOL_TIER_NAMES as Record<string, number>)[key];
    const parsed = Number(key);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return undefined;
}

export function extractRequestedTool(ret: any): string | undefined {
  if (!ret || typeof ret !== 'object') return undefined;
  for (const cand of [ret.needed_tool, ret.toolItem, ret.tool]) {
    if (typeof cand === 'string' && cand.trim().length > 0) return cand.trim();
  }
  return undefined;
}

export function requiresUnauthorizedDiamonds(ret: any, objectiveParams: any, policy: any, { wantsTool = false }: { wantsTool?: boolean } = {}): boolean {
  const allowed = Boolean(objectiveParams?.allowDiamondCraft === true || policy?.allowDiamondCraft === true);
  if (allowed) return false;
  const needed = extractRequestedTool(ret) ?? objectiveParams?.toolItem ?? objectiveParams?.tool ?? null;
  if (typeof needed === 'string' && (needed.includes('diamond') || needed.includes('netherite'))) return true;
  const tier = extractMinToolTier(ret);
  if (tier !== undefined && tier >= 4) return true;
  if (ret?.requiresDiamond === true) return true;
  if (Array.isArray(ret?.missing_materials) && ret.missing_materials.includes('diamond')) return true;
  if (wantsTool) {
    if (typeof objectiveParams?.item === 'string' && DIAMOND_TOOL_TARGETS.has(objectiveParams.item)) return true;
    if (
      Array.isArray(objectiveParams?.items) &&
      objectiveParams.items.length > 0 &&
      objectiveParams.items.every((it: any) => typeof it === 'string' && DIAMOND_TOOL_TARGETS.has(it))
    ) {
      return true;
    }
    const decisions = Array.isArray(ret?.decision) ? ret.decision : (typeof ret?.decision === 'string' ? [ret.decision] : []);
    if (decisions.some((d: any) => typeof d === 'string' && /(?:tier_[45]\b|diamond_pickaxe|diamond)/i.test(d))) {
      return true;
    }
  }
  return false;
}

export function requiresCrossDimension(ret: any, objectiveParams: any, policy: any): boolean {
  const allowed = Boolean(objectiveParams?.allowDimensionTravel === true || policy?.allowDimensionTravel === true);
  if (allowed) return false;
  return Boolean(ret?.cross_dimension === true || ret?.requires_dimension_travel === true);
}

export function compactConfirmedForEscalation(confirmed: any): Record<string, number> {
  if (!confirmed || typeof confirmed !== 'object') return {};
  const entries = Object.entries(confirmed).filter(([, v]) => typeof v === 'number' && Number.isFinite(v) && v > 0);
  if (entries.length <= 3) return Object.fromEntries(entries) as Record<string, number>;
  const total = entries.reduce((sum, [, v]) => sum + (v as number), 0);
  return { total };
}

export function compactRemainingForEscalation(remaining: any): any {
  if (remaining === undefined) return null;
  if (remaining === null || typeof remaining === 'number' || typeof remaining === 'boolean') return remaining;
  if (typeof remaining === 'string') return clipStr(remaining, 48);
  if (Array.isArray(remaining)) return remaining.length;
  if (typeof remaining === 'object') {
    if (typeof remaining.count === 'number') return remaining.count;
    const entries = Object.entries(remaining).slice(0, 2);
    return Object.fromEntries(entries);
  }
  return null;
}

export function formatEscalationDecision(decision: any, reason: any): string | string[] {
  if (typeof decision === 'string' && decision.trim().length > 0) {
    return clipStr(decision.trim(), 64);
  }
  if (Array.isArray(decision)) {
    const parts = decision
      .filter((d) => typeof d === 'string' && d.trim().length > 0)
      .map((d) => clipStr(d.trim(), 48))
      .slice(0, 2);
    if (parts.length > 0) return parts;
  }
  return clipStr(suggestEscalationDecision(reason), 64);
}

export function buildCompactEscalationReceipt({
  playbook,
  checkpoint,
  confirmed,
  remaining,
  reason,
  attempts,
  decision,
  readiness,
  deficits,
  blocker,
}: {
  playbook?: any;
  checkpoint?: any;
  confirmed?: any;
  remaining?: any;
  reason?: any;
  attempts?: any;
  decision?: any;
  readiness?: any;
  deficits?: any;
  blocker?: any;
} = {}): Record<string, any> {
  const out: Record<string, any> = {
    status: 'escalate',
    playbook: String(playbook ?? 'unknown'),
    checkpoint: {
      book: String(checkpoint?.book ?? playbook ?? 'unknown'),
      ...(Number.isFinite(checkpoint?.attempts) ? { step: checkpoint.attempts } : {}),
    },
    confirmed: compactConfirmedForEscalation(confirmed ?? checkpoint?.confirmed),
    remaining: compactRemainingForEscalation(remaining ?? checkpoint?.remaining),
    reason: clipStr(String(reason ?? 'unrecoverable_blocker'), 64),
    attempts: Number.isFinite(attempts) ? attempts : (checkpoint?.attempts ?? 1),
    decision: formatEscalationDecision(decision, reason),
  };
  if (readiness && typeof readiness === 'object' && !Array.isArray(readiness)) {
    const r: Record<string, any> = {};
    for (const [k, v] of Object.entries(readiness).slice(0, 8)) {
      r[k] = typeof v === 'string' ? clipStr(v, 32) : v;
    }
    if (Object.keys(r).length > 0) out.readiness = r;
  }
  if (Array.isArray(deficits) && deficits.length > 0) {
    out.deficits = deficits.slice(0, 8).map((d) => (typeof d === 'string' ? clipStr(d, 40) : cloneJsonSafe(d)));
  } else if (deficits && typeof deficits === 'object' && !Array.isArray(deficits) && Object.keys(deficits).length > 0) {
    const d: Record<string, any> = {};
    for (const [k, v] of Object.entries(deficits).slice(0, 8)) d[k] = typeof v === 'string' ? clipStr(v, 32) : v;
    out.deficits = d;
  }
  if (blocker !== undefined && blocker !== null) {
    out.blocker = typeof blocker === 'string' ? clipStr(blocker, 64) : cloneJsonSafe(blocker);
  }

  if (byteLen(out) <= ESCALATION_MAX_BYTES) return out;

  out.checkpoint = { book: clipStr(out.checkpoint.book, 24) };
  out.reason = clipStr(out.reason, 40);
  out.decision = Array.isArray(out.decision)
    ? clipStr(out.decision[0] ?? 'replan_or_abort', 32)
    : clipStr(out.decision, 32);
  if (out.blocker && typeof out.blocker === 'object') {
    out.blocker = {
      ...(out.blocker.reason ? { reason: clipStr(String(out.blocker.reason), 32) } : {}),
      ...(out.blocker.at ? { at: out.blocker.at } : {}),
    };
  }
  if (byteLen(out) <= ESCALATION_MAX_BYTES) return out;

  if (out.blocker !== undefined) delete out.blocker;
  if (byteLen(out) <= ESCALATION_MAX_BYTES) return out;

  if (Array.isArray(out.deficits) && out.deficits.length > 4) {
    out.deficits = out.deficits.slice(0, 4);
  }
  if (byteLen(out) <= ESCALATION_MAX_BYTES) return out;

  const total = sumConfirmedNumbers(out.confirmed);
  out.confirmed = total > 0 ? { total } : {};
  if (typeof out.remaining === 'object' && out.remaining !== null) out.remaining = null;
  out.playbook = clipStr(out.playbook, 24);
  out.reason = clipStr(out.reason, 24);
  out.decision = clipStr(String(out.decision), 24);
  if (byteLen(out) > ESCALATION_MAX_BYTES) {
    delete out.readiness;
    delete out.deficits;
  }
  return out;
}

export function suggestEscalationDecision(reason: any): string {
  switch (reason) {
    case 'unknown_effects':
    case 'unconfirmed_effect':
      return 'inspect_world_before_retry';
    case 'partial_unresolved':
      return 'verify_partial_progress';
    case 'diamond_craft_requires_approval':
      return 'confirm_diamond_spend';
    case 'cross_dimension_forbidden':
      return 'confirm_dimension_travel';
    case 'protected_region':
    case 'policy_denied':
      return 'choose_unprotected_target';
    case 'inventory_full':
    case 'bag_full':
    case 'no_space':
      return 'clear_bag_or_place_chest';
    case 'needs_tool':
    case 'tool_broken':
    case 'tool_depleted':
    case 'no_tool':
    case 'pickaxe_tier':
      return 'supply_or_authorize_tool';
    case 'low_food':
    case 'low_health':
    case 'hungry':
    case 'starving':
    case 'need_food':
    case 'food_low':
      return 'supply_food_or_retreat';
    case 'bed_unsafe_dimension':
      return 'do_not_sleep_in_nether_or_end';
    case 'no_fuel':
      return 'supply_fuel_for_furnace';
    case 'no_safe_disposal':
    case 'no_step_away_exit':
      return 'move_to_open_space_or_chest';
    case 'owner_halt_unacknowledged':
      return 'acknowledge_owner_halt';
    case 'paused_by_reflex':
      return 'clear_threat_before_resuming';
    case 'break_budget_exhausted':
      return 'increase_break_budget_or_relocate';
    case 'no_targets_found':
      return 'expand_search_radius_or_relocate';
    case 'stall_deferred':
      return 'defer_stalled_target_and_replan';
    case 'zero_progress_loop':
      return 'relocate_or_change_target';
    default:
      return 'replan_or_abort';
  }
}

export function isMakeRoomAuthorized(policy: any, objectiveParams: any): boolean {
  if (objectiveParams?.allowMakeRoom === false) return false;
  return policy?.allowAutoDrop !== false;
}

export function evaluateRecoveryRule({
  objectivePlaybook,
  objectiveParams,
  ret,
  snapshot,
  toolSnapshot,
  policy,
  attemptedStrategies,
  failedStrategies,
  sustainCraftCount,
}: {
  objectivePlaybook: string;
  objectiveParams: any;
  ret: any;
  snapshot: any;
  toolSnapshot: any;
  policy: any;
  attemptedStrategies: Set<string>;
  failedStrategies: Set<string>;
  sustainCraftCount: number;
}): Record<string, any> {
    const retObj = ret && typeof ret === 'object' ? ret : null;
    const reason = typeof retObj?.reason === 'string' ? retObj.reason : null;
    const status = typeof retObj?.status === 'string' ? retObj.status : null;
    const needs = Array.isArray(retObj?.needs) ? retObj.needs : [];

    if (reason === 'diamond_craft_requires_authorization') {
      return { action: 'escalate', reason: 'diamond_craft_requires_approval' };
    }
    if (reason && UNRECOVERABLE_REASONS.has(reason)) {
      return { action: 'escalate', reason };
    }
    if (requiresCrossDimension(retObj, objectiveParams, policy)) {
      return { action: 'escalate', reason: 'cross_dimension_forbidden' };
    }

    const wantsTool =
      TOOL_BLOCK_REASONS.has(reason) ||
      status === 'need_tool' ||
      needs.includes('tool');
    const needsUnauthorizedDiamonds =
      wantsTool && requiresUnauthorizedDiamonds(retObj, objectiveParams, policy, { wantsTool: true });

    const regenMinFood = Number.isFinite(policy?.regenMinFood)
      ? policy.regenMinFood
      : SURVIVAL_RULES_1201.REGEN_MIN_FOOD;
    const wantsFood =
      FOOD_BLOCK_REASONS.has(reason) ||
      needs.includes('food') ||
      (PHYSICAL_PLAYBOOKS.has(objectivePlaybook) &&
        snapshot &&
        (((Number.isFinite(snapshot.health) && snapshot.health <= DEFAULT_FOOD_MIN_HEALTH) &&
          (snapshot.food ?? 20) < regenMinFood) ||
         (Number.isFinite(snapshot.food) && snapshot.food <= DEFAULT_FOOD_MIN_LEVEL)));

    if (wantsFood && !failedStrategies.has('sustain:food') && !attemptedStrategies.has('sustain:food')) {
      if (hasAuthorizedFood(snapshot, toolSnapshot, policy)) {
        return {
          action: 'recover',
          strategyKey: 'sustain:food',
          segment: {
            playbook: 'sustain',
            params: { needs: ['food'] },
            isRecovery: true,
            strategyKey: 'sustain:food',
          },
        };
      }
      if (FOOD_BLOCK_REASONS.has(reason) || needs.includes('food')) {
        return { action: 'escalate', reason: reason ?? 'low_food' };
      }
    }

    const wantsRoom =
      ROOM_BLOCK_REASONS.has(reason) ||
      status === 'make_room' ||
      status === 'need_room' ||
      needs.includes('make_room') ||
      needs.includes('room') ||
      (objectiveParams?.recoverDrops !== true && isRoomAcquiringPlaybook(objectivePlaybook, objectiveParams) && snapshot?.emptySlots === 0);

    if (wantsRoom && !failedStrategies.has('transfer:make_room') && !attemptedStrategies.has('transfer:make_room')) {
      if (isMakeRoomAuthorized(policy, objectiveParams)) {
        const avoidHeading = resolveAvoidHeading(retObj, snapshot);
        return {
          action: 'recover',
          strategyKey: 'transfer:make_room',
          segment: {
            playbook: 'transfer',
            params: {
              mode: 'make_room',
              ...(avoidHeading !== undefined && { avoidHeading }),
            },
            isRecovery: true,
            strategyKey: 'transfer:make_room',
          },
        };
      }
      if (ROOM_BLOCK_REASONS.has(reason) || status === 'make_room' || status === 'need_room' || snapshot?.emptySlots === 0) {
        return { action: 'escalate', reason: reason ?? 'inventory_full' };
      }
    }

    if (wantsTool && !failedStrategies.has('sustain:tool') && !attemptedStrategies.has('sustain:tool')) {
      const toolCraftDisabled = objectiveParams?.allowToolCraft === false;
      if (!toolCraftDisabled && sustainCraftCount >= DEFAULT_MAX_SUSTAIN_TOOL_SEGMENTS) {
        return { action: 'escalate', reason: reason ?? 'tool_craft_budget_exhausted' };
      }
      const toolNeeds = Array.isArray(retObj?.needs) && retObj.needs.length ? retObj.needs : ['tool'];
      const requestedTool = extractRequestedTool(retObj);
      const minToolTier = extractMinToolTier(retObj);
      const minDurability = retObj?.minDurability ?? objectiveParams?.minDurability;
      const diamondAuthorized = Boolean(
        !toolCraftDisabled && (objectiveParams?.allowDiamondCraft === true || policy?.allowDiamondCraft === true)
      );
      const forwardedCraftBudget = Array.isArray(objectiveParams?.craftBudget)
        ? (diamondAuthorized
            ? [...objectiveParams.craftBudget]
            : objectiveParams.craftBudget.filter((m: any) => m !== 'diamond'))
        : null;
      return {
        action: 'recover',
        strategyKey: 'sustain:tool',
        isToolCraft: !toolCraftDisabled,
        segment: {
          playbook: 'sustain',
          params: {
            needs: toolNeeds,
            ...(requestedTool ? { toolItem: requestedTool } : {}),
            ...(minToolTier !== undefined ? { minToolTier } : {}),
            ...(Number.isFinite(minDurability) && minDurability > 0 && { minDurability }),
            allowChestSearch: true,
            ...(toolCraftDisabled ? { maxCrafts: 0 } : {}),
            ...(forwardedCraftBudget ? { craftBudget: forwardedCraftBudget } : {}),
            ...(diamondAuthorized ? { allowDiamondCraft: true } : {}),
          },
          isRecovery: true,
          strategyKey: 'sustain:tool',
          toolCraftDisabled,
          needsUnauthorizedDiamonds,
        },
      };
    }

    if (needsUnauthorizedDiamonds && (failedStrategies.has('sustain:tool') || attemptedStrategies.has('sustain:tool'))) {
      return { action: 'escalate', reason: 'diamond_craft_requires_approval' };
    }

    if (status === 'escalate') {
      return { action: 'escalate', reason: reason ?? 'playbook_escalated' };
    }

    return { action: 'none', reason };
}
