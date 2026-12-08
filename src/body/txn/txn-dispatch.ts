import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import { diffSlotSnapshots } from '../inventory/player-slots.js';
import { key as cellKey } from '../navigation/terrain.js';
import type { UnknownRecord, WindowLike } from '../protocol/types.js';
import { asRecord, asString, errorMessage } from '../protocol/types.js';
import { offClientPacket, onClientPacket } from '../protocol/protocol-adapter.js';
import { notSent, type InvTokenEntry, type LateMatchResult } from './verifier-types.js';
import {
  isReflexSuspensionError,
  sanitizeWindowTitle,
  type ActionTxnContext,
  type ActionTxnObserved,
  type ActionTxnReceipt,
  type ObservedBlockChange,
  type SlotDiffEntry,
  type TxnBlockPacketLike,
} from './mutation-record.js';
import {
  captureBlocks,
  captureVitals,
  cloneSlotDiff,
  dedupeCells,
  packetMatchesExpected,
  resolveDimension,
  selectMinimalTokens,
  snapshotSlots,
} from './txn-snapshots.js';

const BED_ACTIONBAR_MAP: Record<string, { kind: 'reject' | 'confirm'; reason: string }> = {
  'block.minecraft.bed.no_sleep': { kind: 'reject', reason: 'not_night_or_thunder' },
  'block.minecraft.bed.not_safe': { kind: 'reject', reason: 'monsters_nearby' },
  'block.minecraft.bed.too_far_away': { kind: 'reject', reason: 'bed_too_far' },
  'block.minecraft.bed.occupied': { kind: 'reject', reason: 'bed_occupied' },
  'block.minecraft.bed.obstructed': { kind: 'reject', reason: 'bed_obstructed' },
  'sleep.players_sleeping': { kind: 'confirm', reason: 'waiting_other_players' },
  'sleep.skipping_night': { kind: 'confirm', reason: 'skipping_night' },
};

export function reserveTxnFence(tx: ActionTxnContext): void {
  const {
    spec, placementVerifier, body, ledger, mutationRecord,
    epoch, dimension, writeCells, writeKeys, trackedKeys,
    rollbackTargets, expectedAfterFn, matchFn, observedBlocksByKey,
    everChangedKeys, buildObserved, observed,
  } = tx;
  if (!writeKeys.length || !placementVerifier) return;

  const lateBlocksByKey = new Map<string, ObservedBlockChange>();
  let lateSeeded = false;
  let lateOwnSlots: SlotDiffEntry[] | null = null;
  const ensureLateBlocksSeeded = () => {
    if (lateSeeded) return;
    lateSeeded = true;
    for (const [bk, bv] of observedBlocksByKey) lateBlocksByKey.set(bk, { ...bv });
  };
  const buildLateObserved = (changedSlotsOverride: SlotDiffEntry[] = []): ActionTxnObserved => ({
    ...buildObserved(),
    changedBlocks: [...lateBlocksByKey.values()].map((b) => ({
      ...b,
      pos: { ...b.pos },
      properties: { ...b.properties },
    })),
    changedSlots: changedSlotsOverride,
    windowOpened: observed.windowOpened ? { ...observed.windowOpened } : null,
    windowOpenPending: Boolean(observed.windowOpenPending),
    vitalsDelta: observed.vitalsDelta ? { ...observed.vitalsDelta } : null,
    entityDelta: observed.entityDelta ? structuredClone(observed.entityDelta) : null,
  });
  const evaluateLateWithTokens = (getCandidateTokens?: () => InvTokenEntry[]): boolean | LateMatchResult => {
    const candidates = typeof getCandidateTokens === 'function' ? getCandidateTokens() : [];
    if (tx.invCapture) {
      const pick = selectMinimalTokens(candidates, (toks) =>
        tx.evaluateMatch(buildLateObserved(toks.map(cloneSlotDiff))).matched,
      );
      if (!pick.matched) return false;
      spec.onLateRelease?.();
      return pick;
    }
    if (!lateOwnSlots) {
      lateOwnSlots = observed.changedSlots.map((s) => structuredClone(s));
    }
    const ownSlots = lateOwnSlots;
    const pick = selectMinimalTokens(candidates, (toks) =>
      tx.evaluateMatch(buildLateObserved([...ownSlots, ...toks])).matched,
    );
    if (!pick.matched) return false;
    spec.onLateRelease?.();
    return pick;
  };
  const onLateBlock = (packet: TxnBlockPacketLike, getCandidateTokens: () => InvTokenEntry[]) => {
    if (typeof spec.onLateBlock === 'function') {
      const res = spec.onLateBlock(packet, getCandidateTokens);
      if (res === true || (typeof res === 'object' && res?.matched === true)) spec.onLateRelease?.();
      return res;
    }
    if (!packet?.pos) return false;
    if (packet.epoch != null && packet.epoch !== epoch) return false;
    if (dimension != null && packet.dimension != null && packet.dimension !== dimension) return false;
    const k = cellKey(packet.pos);
    if (!matchFn) {
      if (!trackedKeys.has(k)) return false;
      if (!tx.isNoOpBlock(tx.beforeBlocks.get(k), packet)) {
        tx.fenceHandle?.confirmedGeoKeys?.add(k);
        tx.fenceHandle?.rolledBackGeoKeys?.delete(k);
        placementVerifier?.confirmGeometryCell?.(k, packet);
        spec.onLateRelease?.();
        return true;
      }
      return false;
    }
    ensureLateBlocksSeeded();
    const prev = tx.beforeBlocks.get(k);
    if (tx.isNoOpBlock(prev, packet)) {
      if (packet.liveProbe === true) return false;
      lateBlocksByKey.delete(k);
      if (everChangedKeys.has(k)) {
        tx.fenceHandle?.rolledBackGeoKeys?.add(k);
        tx.fenceHandle?.confirmedGeoKeys?.delete(k);
        placementVerifier?.markGeometryUncertain?.(k, {
          entryRef: tx.fenceHandle,
          active: false,
          epoch,
          dimension,
          ...(spec.fenceTtlMs != null && { ttlMs: spec.fenceTtlMs }),
        });
      }
    } else {
      lateBlocksByKey.set(k, {
        pos: { x: packet.pos.x, y: packet.pos.y, z: packet.pos.z },
        beforeState: prev?.state ?? null,
        beforeStateId: prev?.stateId ?? null,
        afterState: packet.rawName ?? packet.state ?? null,
        afterStateId: packet.stateId ?? null,
        properties: packet.properties ? { ...packet.properties } : {},
      });
      if (writeKeys.includes(k)) {
        const targetSpec = rollbackTargets.get(k);
        if (targetSpec != null || expectedAfterFn != null) {
          if (packetMatchesExpected(targetSpec, expectedAfterFn, packet, prev)) {
            tx.fenceHandle?.confirmedGeoKeys?.add(k);
            tx.fenceHandle?.rolledBackGeoKeys?.delete(k);
            placementVerifier?.confirmGeometryCell?.(k, packet);
          }
        } else {
          tx.fenceHandle?.confirmedGeoKeys?.add(k);
          tx.fenceHandle?.rolledBackGeoKeys?.delete(k);
          placementVerifier?.confirmGeometryCell?.(k, packet);
        }
      }
    }
    return evaluateLateWithTokens(getCandidateTokens);
  };
  const onLateInventory = tx.trackInventory && (matchFn || typeof spec.onLateInventory === 'function')
    ? (ev: UnknownRecord, getCandidateTokens: () => InvTokenEntry[]) => {
        if (typeof spec.onLateInventory === 'function') {
          const res = spec.onLateInventory(ev, getCandidateTokens);
          if (res === true || (typeof res === 'object' && res?.matched === true)) spec.onLateRelease?.();
          return res;
        }
        if (!matchFn) return false;
        if (ev?.epoch != null && ev.epoch !== epoch) return false;
        if (dimension != null && ev?.dimension != null && ev.dimension !== dimension) return false;
        ensureLateBlocksSeeded();
        return evaluateLateWithTokens(getCandidateTokens);
      }
    : null;

  tx.fenceHandle = placementVerifier.reserveExternalWrite({
    epoch,
    pos: writeCells[0],
    keys: writeKeys,
    onLateBlock,
    onLateInventory,
    mutationRecord,
    getSlotSnapshot: tx.trackInventory ? () => snapshotSlots(body, ledger) : null,
    ...(spec.fenceTtlMs != null && { uncertainTtlMs: spec.fenceTtlMs }),
    ...(typeof spec.onLateRollback === 'function' && { onLateRollback: spec.onLateRollback }),
  });
}

async function captureTxnBaseline(tx: ActionTxnContext): Promise<unknown> {
  const { spec, body, ledger, placementVerifier, epoch, writeCells, watchCells, rollbackCells, rawBot } = tx;
  try {
    const input = await spec.beforeSend?.();
    tx.assertPreSend();
    tx.beforeBlocks = captureBlocks(body, dedupeCells([...writeCells, ...watchCells, ...rollbackCells]));
    tx.beforeSlots = tx.trackInventory ? snapshotSlots(body, ledger) : new Map();
    tx.startInventorySeq = tx.trackInventory ? (ledger ? ledger.seq : (body.authoritativeInventorySeq?.() ?? 0)) : 0;
    tx.startCraftingSeq = tx.trackInventory ? (ledger?.craftingSeq ?? 0) : 0;
    tx.startArmorSeq = tx.trackInventory ? (ledger?.armorSeq ?? 0) : 0;
    tx.startWindowGen = ledger?.windowGeneration ?? 0;
    tx.startCurrentWindow = rawBot?.currentWindow ?? null;
    tx.beforeVitals = spec.trackVitals ? captureVitals(body) : null;
    const botVehicle = rawBot?.vehicle as { id?: number } | null | undefined;
    tx.beforeMounted = Boolean(botVehicle);
    tx.beforeVehicleId = botVehicle?.id ?? null;
    if (tx.trackInventory && placementVerifier?.beginExternalInventoryCapture) {
      tx.invCapture = placementVerifier.beginExternalInventoryCapture(
        epoch,
        () => snapshotSlots(body, ledger),
        { writeSeq: tx.fenceHandle?.writeSeq ?? null, onTokens: tx.onCaptureTokens },
      );
      if (tx.fenceHandle) tx.fenceHandle.startTokenSeq = tx.invCapture.startTokenSeq;
    }
    return input;
  } catch (err) {
    if (tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
    tx.cleanupListeners();
    throw notSent(err instanceof Error ? err : new ContractError(E.INTERRUPTED, String(err)));
  }
}

export async function wireAndDispatchTxn(
  tx: ActionTxnContext,
  send: (input: unknown) => unknown,
  opts: { maxObservedBlocks: number; defaultTimeoutMs: number; settleMs: number },
): Promise<{ done: true; receipt: ActionTxnReceipt } | { done: false }> {
  const {
    spec, body, placementVerifier, ledger, mutationRecord,
    epoch, signal, softYieldSignal, dimension, writeCells, writeKeys,
    trackedKeys, trackAllBlocks, rollbackTargets, expectedAfterFn,
    matchFn, missingDefault, observedBlocksByKey, everChangedKeys,
    pendingNoOpKeys, observed, rawBot,
  } = tx;

  const onServerBlock = (rawPacket: unknown) => {
    const packet = asRecord(rawPacket) as TxnBlockPacketLike | null;
    if (tx.waitEnded || !tx.capturing || tx.rejectedByServer || !packet?.pos) return;
    if (!tx.isScopeValid() || packet.epoch !== epoch) return;
    if (dimension != null && packet.dimension != null && packet.dimension !== dimension) return;
    const k = cellKey(packet.pos);
    if (!trackAllBlocks && !trackedKeys.has(k)) return;
    const prev = tx.beforeBlocks.get(k);
    if (tx.isNoOpBlock(prev, packet)) {
      if (observedBlocksByKey.delete(k)) {
        observed.changedBlocks = [...observedBlocksByKey.values()];
      }
      if (everChangedKeys.has(k) && writeKeys.includes(k)) {
        tx.fenceHandle?.rolledBackGeoKeys?.add(k);
        tx.fenceHandle?.confirmedGeoKeys?.delete(k);
        placementVerifier?.markGeometryUncertain?.(k, { entryRef: tx.fenceHandle, active: true, epoch, dimension });
      }
      if (
        rollbackTargets.has(k) &&
        !everChangedKeys.has(k) &&
        !packetMatchesExpected(rollbackTargets.get(k), expectedAfterFn, packet, prev)
      ) {
        if (tx.sent) {
          tx.resolveRejectedByServer();
        } else {
          pendingNoOpKeys.add(k);
        }
      }
      return;
    }
    pendingNoOpKeys.delete(k);
    everChangedKeys.add(k);
    if (!observedBlocksByKey.has(k) && observedBlocksByKey.size >= opts.maxObservedBlocks) {
      observed.truncated = true;
      return;
    }
    observedBlocksByKey.set(k, {
      pos: { x: packet.pos.x, y: packet.pos.y, z: packet.pos.z },
      beforeState: prev?.state ?? null,
      beforeStateId: prev?.stateId ?? null,
      afterState: packet.rawName ?? packet.state ?? null,
      afterStateId: packet.stateId ?? null,
      properties: packet.properties ? { ...packet.properties } : {},
    });
    observed.changedBlocks = [...observedBlocksByKey.values()];
    if (writeKeys.includes(k)) {
      const targetSpec = rollbackTargets.get(k);
      if (targetSpec != null || expectedAfterFn != null) {
        if (packetMatchesExpected(targetSpec, expectedAfterFn, packet, prev)) {
          tx.fenceHandle?.confirmedGeoKeys?.add(k);
          tx.fenceHandle?.rolledBackGeoKeys?.delete(k);
          placementVerifier?.confirmGeometryCell?.(k, packet);
        } else {
          tx.fenceHandle?.rolledBackGeoKeys?.add(k);
          tx.fenceHandle?.confirmedGeoKeys?.delete(k);
          placementVerifier?.markGeometryUncertain?.(k, { entryRef: tx.fenceHandle, active: true, epoch, dimension });
        }
      } else {
        tx.fenceHandle?.confirmedGeoKeys?.add(k);
        tx.fenceHandle?.rolledBackGeoKeys?.delete(k);
        placementVerifier?.confirmGeometryCell?.(k, packet);
      }
    }
    tx.triggerCheck();
  };

  const refreshInventoryDiff = () => {
    if (tx.settled || !tx.isScopeValid()) return;
    if (tx.invCapture && placementVerifier) {
      const candidates = placementVerifier.peekExternalInvTokens({ sinceTokenId: tx.invCapture.startTokenSeq });
      observed.changedSlots = candidates.map(cloneSlotDiff);
    } else {
      const afterSlots = snapshotSlots(body, ledger);
      observed.changedSlots = diffSlotSnapshots(tx.beforeSlots, afterSlots) as SlotDiffEntry[];
    }
    tx.triggerCheck();
  };

  tx.onCaptureTokens = matchFn
    ? (ev: UnknownRecord, eventKind: string | null) => {
        if (tx.reconcilingSelf || !tx.capturing || tx.settled || tx.claimedMatch || !tx.isScopeValid()) return;
        if (ev?.epoch != null && ev.epoch !== epoch) return;
        if (dimension != null && ev?.dimension != null && ev.dimension !== dimension) return;
        if (ledger) {
          const seqOk =
            eventKind === 'serverInventory'
              ? ledger.seq > tx.startInventorySeq
              : ledger.seq > tx.startInventorySeq ||
                (ledger.craftingSeq ?? 0) > tx.startCraftingSeq ||
                (ledger.armorSeq ?? 0) > tx.startArmorSeq;
          if (!seqOk) return;
        }
        tx.inventoryObserved = true;
        refreshInventoryDiff();
      }
    : null;

  const onInventoryReceipt = (rawEv: unknown) => {
    const ev = asRecord(rawEv) ?? {};
    if (!tx.capturing || tx.settled || tx.claimedMatch || !tx.isScopeValid()) return;
    if (ev.epoch != null && ev.epoch !== epoch) return;
    if (dimension != null && ev.dimension != null && ev.dimension !== dimension) return;
    if (ledger && ledger.seq <= tx.startInventorySeq && (ledger.craftingSeq ?? 0) <= tx.startCraftingSeq && (ledger.armorSeq ?? 0) <= tx.startArmorSeq) {
      return;
    }
    tx.reconcilingSelf = true;
    try {
      placementVerifier?.reconcileExternalInventory?.(ev, () => snapshotSlots(body, ledger));
    } finally {
      tx.reconcilingSelf = false;
    }
    tx.inventoryObserved = true;
    refreshInventoryDiff();
  };

  const onServerInventory = (rawEv: unknown) => {
    const ev = asRecord(rawEv) ?? {};
    if (!tx.capturing || tx.settled || tx.claimedMatch || !tx.isScopeValid()) return;
    if (ev.epoch != null && ev.epoch !== epoch) return;
    if (dimension != null && ev.dimension != null && ev.dimension !== dimension) return;
    if (ledger && ledger.seq <= tx.startInventorySeq) return;
    tx.reconcilingSelf = true;
    try {
      placementVerifier?.reconcileExternalInventory?.(ev, () => snapshotSlots(body, ledger));
    } finally {
      tx.reconcilingSelf = false;
    }
    tx.inventoryObserved = true;
    refreshInventoryDiff();
  };

  const onOpenWindowPacket = (rawP: unknown) => {
    const p = asRecord(rawP);
    if (!tx.capturing || !p) return;
    observed.windowOpenPending = true;
    const rawTitle = p.windowTitle;
    const titleStr = typeof rawTitle === 'string'
      ? rawTitle
      : (rawTitle && typeof rawTitle === 'object' && typeof (rawTitle as { toString?: () => string }).toString === 'function'
          ? (rawTitle as { toString: () => string }).toString()
          : null);
    tx.latestWireWindow = {
      id: p.windowId,
      rawType: p.inventoryType ?? p.windowType ?? null,
      title: sanitizeWindowTitle(titleStr),
    };
  };
  const onWindowOpen = (rawWin: unknown) => {
    const win = asRecord(rawWin) as WindowLike | null;
    if (!tx.capturing || !win) return;
    const generation = ledger?.current?.id === win.id
      ? (ledger.current.generation ?? tx.startWindowGen + 1)
      : (ledger?.windowGeneration ?? tx.startWindowGen + 1);
    const type = typeof win.type === 'string' ? win.type.replace(/^minecraft:/, '') : (win.type ?? null);
    observed.windowOpened = {
      id: win.id,
      generation,
      type,
      title: sanitizeWindowTitle(typeof win.title === 'string' ? win.title : (tx.latestWireWindow?.title ?? null)),
      slotCount: Array.isArray(win.slots) ? win.slots.length : null,
    };
    observed.windowOpenPending = false;
    tx.triggerCheck();
  };

  const onVitals = () => {
    if (!tx.capturing || !tx.beforeVitals) return;
    const nowVitals = captureVitals(body);
    if (!nowVitals) return;
    if (nowVitals.health !== tx.beforeVitals.health || nowVitals.food !== tx.beforeVitals.food) {
      observed.vitalsDelta = {
        healthBefore: tx.beforeVitals.health,
        healthAfter: nowVitals.health,
        foodBefore: tx.beforeVitals.food,
        foodAfter: nowVitals.food,
      };
      tx.triggerCheck();
    }
  };

  tx.refreshEntityDelta = () => {
    const vehicle = (rawBot?.vehicle as { id?: number } | null | undefined) ?? null;
    const mounted = Boolean(vehicle);
    const vehicleId = vehicle?.id ?? null;
    if (vehicleId !== tx.beforeVehicleId || mounted !== tx.beforeMounted) {
      observed.entityDelta = { mounted, vehicleId };
      return true;
    }
    return false;
  };
  const onVehicleChange = () => {
    if (!tx.capturing) return;
    if (tx.refreshEntityDelta()) tx.triggerCheck();
  };

  const onAbort = () => {
    tx.waitEnded = true;
    if (!tx.settled) {
      tx.settled = true;
      clearTimeout(tx.graceTimer);
      clearTimeout(tx.mainTimer);
      tx.resolveWait('aborted');
    }
  };
  const onEpoch = (nextEpoch: unknown) => {
    if (nextEpoch !== epoch) tx.invalidateScope('epoch_changed');
  };
  const onDimension = (nextDim: unknown) => {
    if (dimension != null && nextDim !== undefined && nextDim !== dimension) {
      tx.invalidateScope('dimension_changed');
    }
  };
  const onDeath = () => tx.invalidateScope('death');
  const onLifecycle = (rawEv: unknown) => {
    const ev = asRecord(rawEv);
    if (!ev) return;
    if (ev.type === 'death') tx.invalidateScope('death');
    else if (ev.type === 'end' || ev.type === 'kicked' || ev.type === 'error') {
      tx.invalidateScope('disconnected');
    } else if (ev.type === 'dimension' || ev.type === 'respawn') {
      if (dimension == null || ev.dimension == null || ev.dimension !== dimension) {
        tx.invalidateScope(ev.type === 'dimension' ? 'dimension_changed' : 'respawn');
      }
    }
  };
  const hasWriteCellInChunk = (cx: number, cz: number) =>
    writeCells.some((p) => Math.floor(p.x / 16) === cx && Math.floor(p.z / 16) === cz);
  const onBodyChunkUnload = (rawEv: unknown) => {
    const ev = asRecord(rawEv);
    if (typeof ev?.chunkX === 'number' && Number.isInteger(ev.chunkX) &&
        typeof ev?.chunkZ === 'number' && Number.isInteger(ev.chunkZ) &&
        hasWriteCellInChunk(ev.chunkX, ev.chunkZ)) {
      tx.invalidateScope('chunk_unloaded');
    }
  };
  const onBotColUnload = (rawCorner: unknown) => {
    const corner = asRecord(rawCorner);
    if (corner && typeof corner.x === 'number' && Number.isFinite(corner.x) &&
        typeof corner.z === 'number' && Number.isFinite(corner.z) &&
        hasWriteCellInChunk(Math.floor(corner.x / 16), Math.floor(corner.z / 16))) {
      tx.invalidateScope('chunk_unloaded');
    }
  };
  const onSleep = () => {
    if (tx.waitEnded || !tx.capturing || tx.rejectedByServer || !tx.isScopeValid()) return;
    observed.slept = true;
    if (matchFn) tx.triggerCheck();
    else {
      tx.settled = true;
      tx.waitEnded = true;
      clearTimeout(tx.graceTimer);
      clearTimeout(tx.mainTimer);
      tx.resolveWait('sleep_confirmed');
    }
  };
  const onActionBar = (msg: unknown) => {
    if (tx.waitEnded || !tx.capturing || tx.rejectedByServer || !tx.isScopeValid()) return;
    const msgRec = asRecord(msg);
    const jsonRec = asRecord(msgRec?.json);
    const extraFirst = Array.isArray(msgRec?.extra) ? asRecord(msgRec.extra[0]) : null;
    const k = typeof msg === 'string'
      ? msg
      : (asString(msgRec?.translate) ?? asString(jsonRec?.translate) ?? asString(extraFirst?.translate) ?? null);
    if (!k || !Object.hasOwn(BED_ACTIONBAR_MAP, k)) return;
    const mapped = BED_ACTIONBAR_MAP[k];
    if (mapped.kind === 'reject') {
      tx.rejectedReason = mapped.reason;
      tx.resolveRejectedByServer();
    } else {
      observed.slept = true;
      observed.sleepNote = mapped.reason;
      if (matchFn) tx.triggerCheck();
      else {
        tx.settled = true;
        tx.waitEnded = true;
        clearTimeout(tx.graceTimer);
        clearTimeout(tx.mainTimer);
        tx.resolveWait('sleep_confirmed');
      }
    }
  };
  const onBotRespawn = () => {
    if (dimension == null || resolveDimension(body) !== dimension) {
      tx.invalidateScope('dimension_changed');
    }
  };

  body.on?.('serverBlock', onServerBlock);
  if (tx.trackInventory) {
    body.on?.('inventoryReceipt', onInventoryReceipt);
    body.on?.('serverInventory', onServerInventory);
    body.on?.('serverEquipment', onInventoryReceipt);
  }
  body.on?.('epoch', onEpoch);
  body.on?.('dimension', onDimension);
  body.on?.('death', onDeath);
  body.on?.('lifecycle', onLifecycle);
  body.on?.('chunkUnload', onBodyChunkUnload);
  onClientPacket(rawBot, 'open_window', onOpenWindowPacket);
  onClientPacket(rawBot, 'open_horse_window', onOpenWindowPacket);
  onClientPacket(rawBot, 'unload_chunk', onBodyChunkUnload);
  rawBot?.on?.('windowOpen', onWindowOpen);
  rawBot?.on?.('mount', onVehicleChange);
  rawBot?.on?.('dismount', onVehicleChange);
  rawBot?.on?.('death', onDeath);
  rawBot?.on?.('respawn', onBotRespawn);
  rawBot?.on?.('chunkColumnUnload', onBotColUnload);
  if (spec.trackVitals) rawBot?.on?.('health', onVitals);
  if (spec.trackSleep) {
    rawBot?.on?.('sleep', onSleep);
    rawBot?.on?.('actionBar', onActionBar);
    body.on?.('sleep', onSleep);
    body.on?.('actionBar', onActionBar);
  }
  signal?.addEventListener('abort', onAbort, { once: true });

  tx.cleanupListeners = () => {
    clearTimeout(tx.graceTimer);
    clearTimeout(tx.mainTimer);
    body.off?.('serverBlock', onServerBlock);
    if (tx.trackInventory) {
      body.off?.('inventoryReceipt', onInventoryReceipt);
      body.off?.('serverInventory', onServerInventory);
      body.off?.('serverEquipment', onInventoryReceipt);
    }
    body.off?.('epoch', onEpoch);
    body.off?.('dimension', onDimension);
    body.off?.('death', onDeath);
    body.off?.('lifecycle', onLifecycle);
    body.off?.('chunkUnload', onBodyChunkUnload);
    offClientPacket(rawBot, 'open_window', onOpenWindowPacket);
    offClientPacket(rawBot, 'open_horse_window', onOpenWindowPacket);
    offClientPacket(rawBot, 'unload_chunk', onBodyChunkUnload);
    rawBot?.off?.('windowOpen', onWindowOpen);
    rawBot?.off?.('mount', onVehicleChange);
    rawBot?.off?.('dismount', onVehicleChange);
    rawBot?.off?.('death', onDeath);
    rawBot?.off?.('respawn', onBotRespawn);
    rawBot?.off?.('chunkColumnUnload', onBotColUnload);
    if (spec.trackVitals) rawBot?.off?.('health', onVitals);
    if (spec.trackSleep) {
      rawBot?.off?.('sleep', onSleep);
      rawBot?.off?.('actionBar', onActionBar);
      body.off?.('sleep', onSleep);
      body.off?.('actionBar', onActionBar);
    }
    signal?.removeEventListener('abort', onAbort);
  };

  const input = await captureTxnBaseline(tx);

  if (!tx.sending && !tx.sent && softYieldSignal?.aborted) {
    if (tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
    throw tx.makeSoftYieldError();
  }
  tx.capturing = true;
  if (tx.fenceHandle) placementVerifier?.beginExternalGeometry?.(tx.fenceHandle);

  let dispatchResult: unknown;
  tx.startInputsSent = mutationRecord?.inputsSent ?? 0;
  try {
    if (!tx.sending && !tx.sent && softYieldSignal?.aborted) {
      throw tx.makeSoftYieldError();
    }
    if (!tx.sending && !tx.sent && signal?.aborted) {
      const abortErr = signal.reason instanceof ContractError
        ? signal.reason
        : new ContractError(E.INTERRUPTED, 'Transaction aborted before dispatch.');
      throw notSent(abortErr);
    }
    tx.sending = true;
    tx.mutation = mutationRecord?.beginMutation({
      kind: spec.kind ?? (writeKeys.length ? 'block' : 'inventory'),
      ...(writeKeys.length && { cellKey: writeKeys[0] }),
    });
    if (tx.fenceHandle) tx.fenceHandle.mutation = tx.mutation;
    dispatchResult = await send(input);
  } catch (err: unknown) {
    const errRec = asRecord(err);
    const errDetails = asRecord(errRec?.details);
    const hasObservedEffect =
      observedBlocksByKey.size > 0 ||
      observed.changedSlots.length > 0 ||
      Boolean(observed.windowOpened || observed.windowOpenPending || observed.vitalsDelta || observed.entityDelta || observed.slept);
    const reflexPreSend =
      isReflexSuspensionError(err, signal) &&
      (mutationRecord == null || (mutationRecord.inputsSent ?? 0) === tx.startInputsSent) &&
      !hasObservedEffect;
    const cleanPreSend =
      errDetails?.dispatch === 'notSent' ||
      (errDetails?.effects === FX.CONFIRMED &&
        (errDetails?.reason === 'aborted_clean' || errDetails?.rejected === true)) ||
      reflexPreSend;
    if (cleanPreSend) {
      tx.rejectMutation(asString(errDetails?.reason) ?? (reflexPreSend ? 'paused_by_reflex' : 'not_sent'));
      if (tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
      throw errDetails?.dispatch === 'notSent' || errDetails?.effects === FX.CONFIRMED ? err : notSent(err);
    }
    tx.sent = true;
    const fenced = Boolean(tx.fenceHandle && body.epoch === epoch && placementVerifier?.holdExternalWrite(tx.fenceHandle));
    if (!fenced && tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
    return {
      done: true,
      receipt: {
        dispatch: 'sent',
        effects: FX.UNKNOWN,
        goalMet: false,
        observed: structuredClone(observed),
        missingEvidence: missingDefault,
        fencedCells: fenced ? writeCells.map((p) => ({ ...p })) : [],
        reason: errorMessage(err) || 'send_interrupted',
      },
    };
  }

  if (dispatchResult === false) {
    tx.rejectMutation('send_declined');
    if (tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
    return {
      done: true,
      receipt: {
        dispatch: 'notSent',
        effects: FX.CONFIRMED,
        goalMet: false,
        observed: tx.buildObserved(),
        missingEvidence: [],
        fencedCells: [],
        reason: 'send_declined',
      },
    };
  }
  tx.sent = true;
  mutationRecord?.markCommitAwaitingAck?.();

  if (!tx.settled && pendingNoOpKeys.size > 0) {
    tx.resolveRejectedByServer();
  } else {
    tx.triggerCheck();
  }
  if (!tx.settled) {
    const waitLimit = matchFn
      ? Math.max(1, spec.timeoutMs ?? opts.defaultTimeoutMs)
      : Math.max(0, spec.settleMs ?? opts.settleMs);
    if (waitLimit === 0) {
      tx.settled = true;
    } else {
      tx.mainTimer = setTimeout(() => {
        tx.waitEnded = true;
        if (!tx.settled) {
          tx.settled = true;
          tx.resolveWait('timeout');
        }
      }, waitLimit);
      await tx.waitPromise;
    }
  }

  if (tx.rejectedByServer) {
    mutationRecord?.clearCommitAwaitingAck?.();
    tx.rejectMutation(tx.rejectedReason);
    if (tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
    return {
      done: true,
      receipt: {
        status: 'blocked',
        dispatch: 'sent',
        effects: FX.CONFIRMED,
        goalMet: false,
        confirmed: false,
        observed: structuredClone(observed),
        missingEvidence: [],
        fencedCells: [],
        reason: tx.rejectedReason,
      },
    };
  }

  return { done: false };
}
