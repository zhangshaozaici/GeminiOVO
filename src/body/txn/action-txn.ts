import { isDeepStrictEqual } from 'node:util';
import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import { diffSlotSnapshots } from '../inventory/player-slots.js';
import { key as cellKey } from '../navigation/terrain.js';
import type { UnknownRecord } from '../protocol/types.js';
import { notSent } from './verifier-types.js';
import {
  isReflexSuspensionReason,
  type ActionTxnBodyLike,
  type ActionTxnContext,
  type ActionTxnLedgerLike,
  type ActionTxnManagerOptions,
  type ActionTxnObserved,
  type ActionTxnPlacementVerifierLike,
  type ActionTxnReceipt,
  type ActionTxnSpec,
  type BlockSnapshotEntry,
  type MatchVerdict,
  type ObservedBlockChange,
  type SlotDiffEntry,
  type TxnBlockPacketLike,
} from './mutation-record.js';
import {
  cloneSlotDiff,
  dedupeCells,
  hasRelevantObservedDiff,
  hasSlotSnapshotSource,
  resolveDimension,
  resolveRollbackTargets,
  selectMinimalTokens,
  snapshotSlots,
} from './txn-snapshots.js';
import { reserveTxnFence, wireAndDispatchTxn } from './txn-dispatch.js';

/**
 * Unified transaction kernel for physical world/inventory/window mutations.
 * Shares the cell write fence with PlacementVerifier and merges inbound
 * block, inventory, window, and vitals receipts under strict epoch/dimension checks.
 */
export class ActionTxnManager {
  #placementVerifier: ActionTxnPlacementVerifierLike | null = null;
  #slotSnapshotProvider: () => Map<number, UnknownRecord>;
  declare body: ActionTxnBodyLike;
  declare ledger: ActionTxnLedgerLike | null;
  declare defaultTimeoutMs: number;
  declare settleMs: number;
  declare graceMs: number;
  declare maxObservedBlocks: number;

  constructor({
    body,
    placementVerifier = null,
    ledger = null,
    defaultTimeoutMs = 1500,
    settleMs = 150,
    graceMs = 35,
    maxObservedBlocks = 128,
  }: ActionTxnManagerOptions = {}) {
    this.body = body ?? { epoch: 0 };
    this.ledger = ledger;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.settleMs = settleMs;
    this.graceMs = graceMs;
    this.maxObservedBlocks = maxObservedBlocks;
    this.#slotSnapshotProvider = () => snapshotSlots(this.body, this.ledger);
    this.placementVerifier = placementVerifier;
  }

  get placementVerifier(): ActionTxnPlacementVerifierLike | null {
    return this.#placementVerifier;
  }

  set placementVerifier(verifier: ActionTxnPlacementVerifierLike | null) {
    this.#placementVerifier = verifier ?? null;
    if (
      this.#placementVerifier &&
      typeof this.#placementVerifier.setSlotSnapshotProvider === 'function' &&
      hasSlotSnapshotSource(this.body, this.ledger)
    ) {
      this.#placementVerifier.setSlotSnapshotProvider(this.#slotSnapshotProvider);
    }
  }

  async run(spec: ActionTxnSpec = {}, send?: (input: unknown) => unknown): Promise<ActionTxnReceipt> {
    if (typeof send !== 'function') {
      throw notSent(new ContractError(E.BAD_ARGUMENT, 'ActionTxn requires a send callback.'));
    }

    const tx = this._createTxnContext(spec);
    tx.assertPreSend();
    reserveTxnFence(tx);

    try {
      const dispatchOutcome = await wireAndDispatchTxn(tx, send, {
        maxObservedBlocks: this.maxObservedBlocks,
        defaultTimeoutMs: this.defaultTimeoutMs,
        settleMs: this.settleMs,
      });
      if (dispatchOutcome.done) return dispatchOutcome.receipt;
      return this._reconcileAndFence(tx);
    } finally {
      tx.invCapture?.end();
      tx.cleanupListeners();
    }
  }

  private _createTxnContext(spec: ActionTxnSpec): ActionTxnContext {
    const { body, placementVerifier, ledger } = this;
    const { mutationRecord } = spec;
    const epoch = spec.epoch ?? body.epoch;
    const signal = spec.signal ?? null;
    const softYieldSignal = spec.softYieldSignal ?? null;
    const dimension = spec.dimension ?? resolveDimension(body);
    const writeCells = dedupeCells(spec.writeCells);
    const watchCells = dedupeCells(spec.watchCells);
    const writeKeys = writeCells.map((p) => cellKey(p));
    const watchKeys = watchCells.map((p) => cellKey(p));
    const { perCell: rollbackTargets, cells: rollbackCells } = resolveRollbackTargets(spec, writeCells);
    const expectedAfterFn = typeof spec.expectedAfter === 'function' ? spec.expectedAfter : null;
    const trackedKeys = new Set([...writeKeys, ...watchKeys, ...rollbackTargets.keys()]);
    const trackAllBlocks = spec.trackAllBlocks === true;
    const trackInventory = spec.trackInventory !== false;
    const watchSlotSet = Array.isArray(spec.watchSlots) || spec.watchSlots instanceof Set ? new Set<number>(spec.watchSlots) : null;
    const matchFn = typeof spec.match === 'function' ? spec.match : null;
    const missingDefault = Array.isArray(spec.missingEvidence) && spec.missingEvidence.length
      ? [...spec.missingEvidence]
      : ['missing_server_receipt'];

    const observedBlocksByKey = new Map<string, ObservedBlockChange>();
    const everChangedKeys = new Set<string>();
    const pendingNoOpKeys = new Set<string>();
    const buildObserved = (): ActionTxnObserved => ({
      changedBlocks: [...observedBlocksByKey.values()].map((b) => ({ ...b, pos: { ...b.pos }, properties: { ...b.properties } })),
      changedSlots: [],
      windowOpened: null,
      windowOpenPending: false,
      vitalsDelta: null,
      entityDelta: null,
      slept: false,
      sleepNote: null,
      truncated: false,
    });
    const observed: ActionTxnObserved = buildObserved();

    let resolveWait: (reason: unknown) => void = () => {};
    const waitPromise = new Promise<unknown>((resolve) => {
      resolveWait = resolve;
    });

    const tx: ActionTxnContext = {
      spec,
      body,
      placementVerifier,
      ledger,
      mutationRecord,
      epoch,
      signal,
      softYieldSignal,
      dimension,
      writeCells,
      watchCells,
      writeKeys,
      watchKeys,
      rollbackTargets,
      rollbackCells,
      expectedAfterFn,
      trackedKeys,
      trackAllBlocks,
      trackInventory,
      watchSlotSet,
      matchFn,
      missingDefault,
      rawBot: body?.session?.bot ?? body?._bot ?? null,
      sending: false,
      sent: false,
      mutation: undefined,
      beforeBlocks: new Map(),
      beforeSlots: new Map(),
      startInventorySeq: 0,
      startCraftingSeq: 0,
      startArmorSeq: 0,
      startWindowGen: 0,
      startCurrentWindow: null,
      beforeVitals: null,
      beforeVehicleId: null,
      beforeMounted: false,
      startInputsSent: 0,
      observedBlocksByKey,
      everChangedKeys,
      pendingNoOpKeys,
      buildObserved,
      observed,
      invCapture: null,
      fenceHandle: null,
      capturing: false,
      settled: false,
      waitEnded: false,
      rejectedByServer: false,
      rejectedReason: 'rejected_by_server',
      invalidatedReason: null,
      claimedMatch: false,
      claimedTokens: [],
      inventoryObserved: false,
      reconcilingSelf: false,
      latestWireWindow: null,
      graceTimer: undefined,
      mainTimer: undefined,
      waitPromise,
      resolveWait,
      cleanupListeners: () => {},
      onCaptureTokens: null,
      refreshEntityDelta: () => false,
      confirmed: (receipt: ActionTxnReceipt) => {
        if (tx.mutation) mutationRecord?.confirmMutation(tx.mutation);
        return receipt;
      },
      rejectMutation: (reason?: string) => {
        if (tx.mutation) mutationRecord?.rejectMutation(tx.mutation, reason);
      },
      makeSoftYieldError: () =>
        notSent(
          new ContractError(E.INTERRUPTED, 'Transaction yielded to owner before dispatch.', {
            details: {
              reason: 'yielded_to_owner',
              dispatch: 'notSent',
              wholeCallNotSent: true,
              effects: FX.CONFIRMED,
            },
          }),
        ),
      assertPreSend: () => {
        if (body.epoch !== epoch) {
          throw notSent(new ContractError(E.EPOCH_STALE, 'Connection epoch changed before dispatch.'));
        }
        if (!tx.sending && !tx.sent && softYieldSignal?.aborted) {
          throw tx.makeSoftYieldError();
        }
        if (signal?.aborted) {
          const err = signal.reason instanceof ContractError ? signal.reason : new ContractError(E.INTERRUPTED, 'Transaction aborted before dispatch.');
          throw notSent(err);
        }
        if (dimension != null && resolveDimension(body) !== dimension) {
          throw notSent(new ContractError(E.EPOCH_STALE, 'Dimension changed before dispatch.'));
        }
        try {
          spec.guard?.();
        } catch (err) {
          throw notSent(err instanceof Error ? err : new ContractError(E.INTERRUPTED, String(err)));
        }
      },
      evaluateMatch: (obs: ActionTxnObserved): MatchVerdict => {
        if (!matchFn) return { matched: false, missing: [] };
        const res = matchFn(obs);
        if (typeof res === 'boolean') return { matched: res, missing: res ? [] : missingDefault };
        return {
          matched: Boolean(res?.matched),
          missing: Array.isArray(res?.missing) && res.missing.length ? res.missing : (res?.matched ? [] : missingDefault),
        };
      },
      isNoOpBlock: (prev: BlockSnapshotEntry | null | undefined, packet: TxnBlockPacketLike) =>
        Boolean(
          !spec.allowSameStateBlock &&
          prev &&
          prev.stateId === (packet.stateId ?? null) &&
          prev.state === (packet.rawName ?? packet.state ?? null) &&
          isDeepStrictEqual(prev.properties ?? {}, packet.properties ?? {}),
        ),
      isScopeValid: () =>
        !tx.invalidatedReason &&
        body.epoch === epoch &&
        (dimension == null || resolveDimension(body) === dimension),
      invalidateScope: (reason: string) => {
        if (!tx.invalidatedReason) tx.invalidatedReason = reason;
        tx.waitEnded = true;
        if (!tx.settled) {
          tx.settled = true;
          clearTimeout(tx.graceTimer);
          clearTimeout(tx.mainTimer);
          resolveWait(reason);
        }
      },
      resolveRejectedByServer: () => {
        if (tx.settled) return;
        tx.waitEnded = true;
        tx.rejectedByServer = true;
        tx.settled = true;
        clearTimeout(tx.graceTimer);
        clearTimeout(tx.mainTimer);
        if (tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
        resolveWait('rejected_by_server');
      },
      triggerCheck: () => {
        if (tx.waitEnded || tx.settled || !tx.capturing || !tx.isScopeValid()) return;
        if (matchFn) {
          if (tx.invCapture && placementVerifier) {
            if (!tx.isScopeValid() || signal?.aborted) return;
            const candidates = tx.inventoryObserved
              ? placementVerifier.peekExternalInvTokens({ sinceTokenId: tx.invCapture.startTokenSeq })
              : [];
            observed.changedSlots = candidates.map(cloneSlotDiff);
            const pick = selectMinimalTokens(candidates, (toks) =>
              tx.evaluateMatch({ ...observed, changedSlots: toks.map(cloneSlotDiff) }).matched,
            );
            if (!pick.matched) return;
            placementVerifier.claimExternalInvTokens(pick.consumedTokens);
            tx.claimedTokens = pick.consumedTokens;
            tx.claimedMatch = true;
            tx.settled = true;
            resolveWait('matched');
            return;
          }
          if (tx.evaluateMatch(observed).matched) {
            tx.claimedMatch = true;
            tx.settled = true;
            resolveWait('matched');
          }
          return;
        }
        if (hasRelevantObservedDiff(observed, { writeCells, watchSlotSet }) && spec.graceMs !== 0 && !tx.graceTimer) {
          const g = Math.min(spec.graceMs ?? this.graceMs, Math.max(1, spec.settleMs ?? this.settleMs));
          tx.graceTimer = setTimeout(() => {
            tx.waitEnded = true;
            if (!tx.settled) {
              tx.settled = true;
              resolveWait('settled');
            }
          }, g);
          tx.graceTimer.unref?.();
        }
      },
    };

    return tx;
  }

  private _reconcileAndFence(tx: ActionTxnContext): ActionTxnReceipt {
    const {
      body, placementVerifier, ledger, mutationRecord, epoch, signal, dimension,
      writeCells, watchSlotSet, matchFn, missingDefault, observed, rawBot,
    } = tx;
    mutationRecord?.clearCommitAwaitingAck?.();

    const isReflexPause = Boolean(signal?.aborted && isReflexSuspensionReason(signal.reason));
    const canConfirmOnSettle = !signal?.aborted || isReflexPause;

    if (tx.trackInventory && !tx.claimedMatch && tx.isScopeValid()) {
      if (tx.invCapture && placementVerifier) {
        if (
          tx.isScopeValid() &&
          canConfirmOnSettle &&
          (tx.inventoryObserved ||
            (ledger && (ledger.seq > tx.startInventorySeq || (ledger.craftingSeq ?? 0) > tx.startCraftingSeq || (ledger.armorSeq ?? 0) > tx.startArmorSeq)))
        ) {
          tx.reconcilingSelf = true;
          try {
            placementVerifier.reconcileExternalInventory?.({ epoch, dimension }, () => snapshotSlots(body, ledger));
          } finally {
            tx.reconcilingSelf = false;
          }
          tx.inventoryObserved = true;
        }
        const candidates = tx.inventoryObserved
          ? placementVerifier.peekExternalInvTokens({ sinceTokenId: tx.invCapture.startTokenSeq })
          : [];
        observed.changedSlots = candidates.map(cloneSlotDiff);
      } else if (
        ledger &&
        (ledger.seq > tx.startInventorySeq || (ledger.craftingSeq ?? 0) > tx.startCraftingSeq || (ledger.armorSeq ?? 0) > tx.startArmorSeq)
      ) {
        observed.changedSlots = diffSlotSnapshots(tx.beforeSlots, snapshotSlots(body, ledger)) as SlotDiffEntry[];
      }
    }

    if (
      !observed.windowOpened &&
      (tx.latestWireWindow != null ||
        (rawBot?.currentWindow && rawBot.currentWindow !== tx.startCurrentWindow) ||
        (ledger?.windowGeneration ?? 0) > tx.startWindowGen)
    ) {
      observed.windowOpenPending = true;
    }
    tx.refreshEntityDelta();

    const buildUnknownReceipt = (missingEvidence: string[], fallbackReason: string): ActionTxnReceipt => {
      const hasObservedEffect =
        observed.changedBlocks.length > 0 ||
        observed.changedSlots.length > 0 ||
        Boolean(observed.windowOpened || observed.windowOpenPending || observed.vitalsDelta || observed.entityDelta || observed.slept);
      if (isReflexPause && tx.isScopeValid() && mutationRecord != null && (mutationRecord.inputsSent ?? 0) === tx.startInputsSent && !hasObservedEffect) {
        tx.rejectMutation('paused_by_reflex');
        if (tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
        return {
          dispatch: 'notSent',
          effects: FX.CONFIRMED,
          goalMet: false,
          observed: structuredClone(observed),
          missingEvidence: [],
          fencedCells: [],
          reason: 'paused_by_reflex',
        };
      }
      if (tx.spec.nonDestructive === true && tx.isScopeValid() && !signal?.aborted && !hasObservedEffect) {
        tx.rejectMutation('no_op');
        if (tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
        return {
          ...(tx.spec.kind === 'window_open' ? {} : { status: 'blocked' }),
          dispatch: 'sent',
          effects: FX.CONFIRMED,
          goalMet: false,
          confirmed: false,
          observed: structuredClone(observed),
          missingEvidence: [],
          fencedCells: [],
          reason: 'no_op',
        };
      }
      const reason = tx.invalidatedReason
        ? tx.invalidatedReason
        : body.epoch !== epoch
          ? 'epoch_changed'
          : (dimension != null && resolveDimension(body) !== dimension)
            ? 'dimension_changed'
            : signal?.aborted
              ? 'aborted'
              : fallbackReason;
      const fenced = Boolean(tx.fenceHandle && tx.isScopeValid() && placementVerifier?.holdExternalWrite(tx.fenceHandle));
      if (!fenced && tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
      const unknownRes: ActionTxnReceipt = {
        dispatch: 'sent',
        effects: FX.UNKNOWN,
        goalMet: false,
        observed: structuredClone(observed),
        missingEvidence,
        fencedCells: fenced ? writeCells.map((p) => ({ ...p })) : [],
        reason,
      };
      if (tx.mutation && writeCells.length === 0) {
        Object.defineProperty(unknownRes, '_settleAbortedClean', {
          value: () => { tx.rejectMutation('aborted_clean'); },
          enumerable: false,
        });
      }
      return unknownRes;
    };

    if (matchFn) {
      if (tx.claimedMatch) {
        const verdict = tx.evaluateMatch(observed);
        if (verdict.matched && tx.isScopeValid()) {
          if (tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
          return tx.confirmed({
            dispatch: 'sent',
            effects: FX.CONFIRMED,
            goalMet: true,
            observed: structuredClone(observed),
            missingEvidence: [],
            fencedCells: [],
          });
        }
        if (tx.claimedTokens.length) {
          placementVerifier?.unclaimExternalInvTokens?.(tx.claimedTokens);
          tx.claimedTokens = [];
        }
        tx.claimedMatch = false;
      } else if (tx.invCapture && placementVerifier) {
        const candidates = tx.inventoryObserved && tx.isScopeValid()
          ? placementVerifier.peekExternalInvTokens({ sinceTokenId: tx.invCapture.startTokenSeq })
          : [];
        if (tx.isScopeValid() && canConfirmOnSettle) {
          const pick = selectMinimalTokens(candidates, (toks) =>
            tx.evaluateMatch({ ...observed, changedSlots: toks.map(cloneSlotDiff) }).matched,
          );
          if (pick.matched) {
            observed.changedSlots = candidates.map(cloneSlotDiff);
            placementVerifier.claimExternalInvTokens(pick.consumedTokens);
            tx.claimedTokens = pick.consumedTokens;
            tx.claimedMatch = true;
            if (tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
            return tx.confirmed({
              dispatch: 'sent',
              effects: FX.CONFIRMED,
              goalMet: true,
              observed: structuredClone(observed),
              missingEvidence: [],
              fencedCells: [],
            });
          }
        }
      } else {
        const verdict = tx.evaluateMatch(observed);
        if (verdict.matched && tx.isScopeValid() && canConfirmOnSettle) {
          if (tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
          return tx.confirmed({
            dispatch: 'sent',
            effects: FX.CONFIRMED,
            goalMet: true,
            observed: structuredClone(observed),
            missingEvidence: [],
            fencedCells: [],
          });
        }
      }
      const verdict = tx.evaluateMatch(observed);
      return buildUnknownReceipt(verdict.missing, verdict.missing[0] ?? 'missing_server_receipt');
    }

    if (tx.isScopeValid() && canConfirmOnSettle && hasRelevantObservedDiff(observed, { writeCells, watchSlotSet })) {
      if (tx.invCapture && placementVerifier && writeCells.length === 0) {
        const candidates = tx.inventoryObserved
          ? placementVerifier.peekExternalInvTokens({ sinceTokenId: tx.invCapture.startTokenSeq })
          : [];
        const toClaim = watchSlotSet ? candidates.filter((t) => t.slot !== null && watchSlotSet.has(t.slot)) : candidates;
        if (toClaim.length) {
          placementVerifier.claimExternalInvTokens(toClaim);
        }
      }
      if (tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
      return tx.confirmed({
        dispatch: 'sent',
        effects: FX.CONFIRMED,
        goalMet: null,
        observed: structuredClone(observed),
        missingEvidence: [],
        fencedCells: [],
      });
    }

    return buildUnknownReceipt(missingDefault, 'missing_server_receipt');
  }
}
