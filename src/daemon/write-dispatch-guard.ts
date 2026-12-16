import { randomUUID } from 'node:crypto';
import type { WindowTransferEvidence } from '../body/index.js';
import {
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  ContractError,
  classifyReceipt,
  isValidPoint,
} from '../contracts/index.js';
import { safeBodyDimension } from './body-accessors.js';
import { capabilities, planWriteProof } from './receipt-projector.js';
import { buildTransferReconciliationClue, captureUnknownTransferEvidence } from './transfer-reconciliation.js';
import type { JobQueueManagerHost } from './queue-events.js';
import {
  asNumber,
  asRecord,
  asString,
  type ActionReceipt,
  type DaemonBodyPortLike,
  type JobRecord,
  type PlanRecord,
  type UnknownRecord,
} from './types.js';

const READONLY_WINDOW_ACTIONS = new Set(['close', 'inspect', 'inspect_slots', 'slot_options']);

function isMutatingWriteCall(cap: string, args: UnknownRecord): boolean {
  const spec = capabilities.get(cap);
  if (!spec || spec.kind !== 'write') return false;
  if (cap === 'mc.window') {
    const action = asString(args.action);
    if (action && READONLY_WINDOW_ACTIONS.has(action)) return false;
  }
  return true;
}

interface MoveSlotContext {
  sourceSlot: number | null;
  targetSlot: number | null;
  sourceItem: string | null;
  sourceCount: number | null;
}

function findSlotByField(slots: unknown, field: 'slot' | 'windowSlot', value: number): UnknownRecord | null {
  if (!Array.isArray(slots)) return null;
  for (const raw of slots) {
    const rec = asRecord(raw);
    if (rec && asNumber(rec[field]) === value) return rec;
  }
  return null;
}

function inspectMoveSlotContext(
  body: DaemonBodyPortLike,
  win: UnknownRecord | null,
  args: UnknownRecord,
): MoveSlotContext {
  const isOpenContainer = Boolean(win && win.isPlayerInventory !== true);
  const invStart = isOpenContainer ? (asNumber(win?.inventoryStart) ?? null) : null;
  const sourceSlot = asNumber(args.action === 'quickMove' ? args.slot : args.from) ?? null;
  const targetSlotArg = asNumber(args.to) ?? null;
  // Container slots precede the player section in every external window.
  // Never interpret a player's own window number as a container-relative slot.
  const targetSlot = invStart !== null
    ? (targetSlotArg !== null && targetSlotArg < invStart ? targetSlotArg
      : sourceSlot !== null && sourceSlot < invStart ? sourceSlot : null)
    : sourceSlot !== null && targetSlotArg !== null ? Math.min(sourceSlot, targetSlotArg) : null;

  let sourceRec: UnknownRecord | null = null;
  if (sourceSlot !== null && isOpenContainer && win?.inventoryStateStale !== true && win?.stale !== true) {
    if (invStart !== null && sourceSlot < invStart) {
      sourceRec = findSlotByField(win?.containerSlots, 'slot', sourceSlot);
    } else if (invStart !== null && sourceSlot >= invStart) {
      const playerSlotIdx = sourceSlot - invStart + 9;
      if (Array.isArray(win?.playerSlots)) {
        for (const raw of win.playerSlots) {
          const rec = asRecord(raw);
          if (!rec) continue;
          const ws = asNumber(rec.windowSlot);
          if (ws === sourceSlot || (rec.windowSlot == null && asNumber(rec.slot) === playerSlotIdx)) {
            sourceRec = rec;
            break;
          }
        }
      }
      if (!sourceRec) {
        const snap = asRecord(body.slotSnapshot?.());
        const slots = Array.isArray(snap?.slots) ? snap.slots : null;
        if (slots && playerSlotIdx >= 0 && playerSlotIdx < slots.length) {
          sourceRec = asRecord(slots[playerSlotIdx]);
        }
      }
    } else {
      sourceRec =
        findSlotByField(win?.containerSlots, 'slot', sourceSlot) ??
        findSlotByField(win?.playerSlots, 'windowSlot', sourceSlot);
    }
  }

  const rawItem = asString(sourceRec?.name)?.replace(/^minecraft:/, '') ?? null;
  const sourceItem = rawItem && rawItem !== 'air' ? rawItem : null;
  const rawCount = asNumber(sourceRec?.count);
  const sourceCount =
    sourceItem && rawCount !== undefined && Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : null;
  return { sourceSlot, targetSlot, sourceItem, sourceCount };
}

export interface WriteDispatchGuardState {
  isMutatingWrite: boolean;
  reservedSlot: boolean;
  opId?: string;
  transfer?: WindowTransferEvidence;
  windowGeneration: number | null;
  sourceSlot: number | null;
  targetSlot: number | null;
  expectedCount: number | null;
  item: string | null;
}

export function assertAndReserveWriteDispatch(opts: {
  cap: string;
  args: UnknownRecord;
  job: JobRecord;
  plan: PlanRecord | null | undefined;
  host: JobQueueManagerHost;
  body: DaemonBodyPortLike;
}): WriteDispatchGuardState {
  const { cap, args, job, plan, host, body } = opts;
  if (!isMutatingWriteCall(cap, args)) {
    return {
      isMutatingWrite: false,
      reservedSlot: false,
      windowGeneration: null,
      sourceSlot: null,
      targetSlot: null,
      expectedCount: null,
      item: null,
    };
  }
  if (job.stepCheckpoint?.unresolvedDispatch) {
    throw new ContractError(E.UNCONFIRMED_EFFECT, 'Pipeline fenced after an unconfirmed write.', {
      details: { dispatch: 'notSent', wholeCallNotSent: true, effects: FX.CONFIRMED, reason: 'unconfirmed_write_fence' },
    });
  }
  if (plan && (plan.effects === FX.UNKNOWN || Boolean(plan.tripLedger?.pendingReconcile) || host.unresolvedWrites?.hasUnresolvedForPlan(plan.id))) {
    throw new ContractError(E.UNCONFIRMED_EFFECT, 'Pipeline has an unresolved write pending reconciliation; verify before sending another write.', {
      details: { dispatch: 'notSent', wholeCallNotSent: true, effects: FX.CONFIRMED, reason: 'unconfirmed_write_fence' },
    });
  }
  const reserved = host.unresolvedWrites?.tryReserveWriteSlot() ?? true;
  if (!reserved) {
    throw new ContractError(
      E.UNCONFIRMED_EFFECT,
      'Unresolved write reconciliation pool is at capacity; inspect status() and reconcile before dispatching new writes.',
      {
        details: { dispatch: 'notSent', wholeCallNotSent: true, effects: FX.CONFIRMED, reason: 'unresolved_pool_full' },
      },
    );
  }
  const isTransfer = cap === 'mc.window' && (args.action === 'move' || args.action === 'quickMove');
  const win = isTransfer ? asRecord(body.inspectWindow?.()) : null;
  const isOpenContainer = Boolean(win && win.isPlayerInventory !== true);
  const windowGeneration = isOpenContainer ? (asNumber(win?.windowGeneration) ?? null) : null;
  const slotCtx: MoveSlotContext =
    isTransfer
      ? inspectMoveSlotContext(body, win, args)
      : { sourceSlot: null, targetSlot: null, sourceItem: null, sourceCount: null };
  const item = slotCtx.sourceItem ?? asString(args.item)?.replace(/^minecraft:/, '') ?? plan?.tripLedger?.item ?? null;
  const rawExpected = asNumber(args.count) ?? slotCtx.sourceCount;
  const expectedCount = rawExpected !== undefined && rawExpected !== null && rawExpected > 0 ? Math.floor(rawExpected) : null;
  return {
    isMutatingWrite: true,
    reservedSlot: Boolean(host.unresolvedWrites),
    ...(isTransfer ? { opId: randomUUID() } : {}),
    windowGeneration,
    sourceSlot: slotCtx.sourceSlot,
    targetSlot: slotCtx.targetSlot,
    expectedCount,
    item,
  };
}

export function recordCapabilityUnknownWrite(opts: {
  guard: WriteDispatchGuardState;
  cap: string;
  args: UnknownRecord;
  job: JobRecord;
  plan: PlanRecord | null | undefined;
  host: JobQueueManagerHost;
  body: DaemonBodyPortLike;
  receiptOrErrDetails: unknown;
  errCode?: string | null;
  bodyCalled: boolean;
}): void {
  const { guard, cap, args, job, plan, host, body, receiptOrErrDetails, errCode, bodyCalled } = opts;
  if (!guard.isMutatingWrite || !bodyCalled) return;
  const rec = asRecord(receiptOrErrDetails);
  if (rec?.wholeCallNotSent === true) return;
  const proof = planWriteProof(rec, errCode);
  const isUnknown =
    proof.isUnknown ||
    rec?.effects === FX.UNKNOWN ||
    (rec != null && classifyReceipt(rec).isUnknown) ||
    errCode === E.UNCONFIRMED_EFFECT;
  if (!isUnknown) return;

  job.hasLocalUnknownWrite = true;
  const { transfer } = guard;
  const opId = guard.opId ?? randomUUID();
  const resolvedExpectedCount = transfer?.expectedCount ?? guard.expectedCount ?? asNumber(rec?.count) ?? null;
  const resolvedItem = transfer?.item ?? guard.item ?? asString(rec?.item)?.replace(/^minecraft:/, '') ?? null;
  const resolvedWindowGen = transfer?.generation ?? guard.windowGeneration ?? asNumber(rec?.windowGeneration) ?? null;
  const sourceSlot = transfer?.from ?? guard.sourceSlot;
  const targetSlot = transfer ? (transfer.deposit ? transfer.to : transfer.from) : guard.targetSlot;
  captureUnknownTransferEvidence(job, cap, args, rec, body, errCode, {
    opId,
    expectedCount: resolvedExpectedCount,
    item: resolvedItem,
    sourceSlot,
    targetSlot,
    windowGeneration: resolvedWindowGen,
  });
  const worldKey = job.worldKey ?? plan?.worldKey ?? host.activeWorldKey();
  const clue =
    job.lastUnknownTransfer ??
    buildTransferReconciliationClue({ job, plan, invocation: job.invocation, result: rec as ActionReceipt | null, body });
  if (clue) {
    clue.op_id = opId;
    if (transfer) {
      clue.container_pos = { ...transfer.pos };
      clue.dimension = transfer.dimension;
      clue.item = transfer.item;
      clue.expected_count = transfer.expectedCount;
    }
  }
  const fallbackReceipt: ActionReceipt = {
    ...(rec ?? {}),
    effects: FX.UNKNOWN,
    ...(errCode ? { reason: asString(rec?.reason) ?? errCode } : {}),
  };
  const posRaw = transfer?.pos ?? clue?.container_pos ?? rec?.containerPos ?? args.pos;
  const containerPos = isValidPoint(posRaw) ? { x: Math.floor(posRaw.x), y: Math.floor(posRaw.y), z: Math.floor(posRaw.z) } : null;

  host.unresolvedWrites?.record({
    opId,
    requestId: job.requestId ?? null,
    signature: job.dedupSig ?? (job.requestId ? host.getRequestSignature?.(job.requestId) ?? null : null),
    jobId: job.id,
    planId: plan?.id ?? null,
    planRev: plan?.rev ?? null,
    stepId: plan?.current ?? null,
    worldKey,
    epoch: job.epoch ?? host.getEpoch(),
    windowGeneration: resolvedWindowGen,
    operation: asString(clue?.operation) ?? (cap === 'mc.window' ? `mc.window:${asString(args.action) ?? 'transfer'}` : cap),
    item: asString(clue?.item) ?? resolvedItem ?? null,
    containerPos,
    dimension: asString(clue?.dimension) ?? safeBodyDimension(body) ?? 'overworld',
    expectedCount: resolvedExpectedCount,
    transfer,
    sourceSlot,
    targetSlot,
    reconciliation: clue,
    receipt: fallbackReceipt,
    compactReceipt: fallbackReceipt,
  });
}
