import { installDig763 } from './dig-763.js';
import type { UnpackedMultiBlockRecord } from './protocol-adapter.js';
import { getRegistryTables, sectionCoord } from '../world-query/index.js';
import { handSlot, mapPlayerSetSlot, type SlotPacketLike } from '../inventory/player-slots.js';
import type { ContainerMemoryRecord } from '../inventory/container-memory.js';
import { installDismountFix } from '../navigation/dismount-physics.js';
import { tickSurfaceBuoyancy } from '../navigation/water-buoyancy.js';
import { blockProperties, distance, key } from '../navigation/terrain.js';
import {
  NEAR_CHUNK_MUTATION_RADIUS,
  NEAR_WORLD_MUTATION_RADIUS,
  normalize,
  vec,
  xyz,
} from '../world/driver-helpers.js';
import {
  asRecord,
  isVec3Like,
  type BlockLike,
  type UnknownRecord,
  type Vec3Like,
  type WindowLike,
} from './types.js';
import {
  asFallWater,
  shouldInvalidateContainerMemory,
  type BridgeBindContext,
} from './event-bridge-session.js';

interface CapturedCellBeforePatch {
  existing: ContainerMemoryRecord | null;
  prevStateId: number | null;
  prevName: string | null;
  prevProps: UnknownRecord | null;
  dim: string;
}

export function installBotWrappersAndGatedWrite(ctx: BridgeBindContext): void {
  const { driver, session: s, bot, channel } = ctx;

  const disposeDismount = installDismountFix(bot);
  if (typeof disposeDismount === 'function') s.removers.push(disposeDismount);

  driver._wrapBotGenericPlace(bot);
  if (!bot.dig763 && typeof bot.dig !== 'function') {
    const confirmTimeoutMs = driver.verifier?.digConfirmTimeoutMs;
    installDig763(bot, {
      ledger: driver.ledger,
      body: driver,
      getEpoch: () => driver.epoch,
      getDimension: () => driver.dimension(),
      sequenceCounter: s.sequenceCounter,
      ...(typeof confirmTimeoutMs === 'number' && Number.isFinite(confirmTimeoutMs) ? { confirmTimeoutMs } : {}),
    });
  }
  const dig763Rec = asRecord(bot.dig763);
  if (typeof dig763Rec?.destroy === 'function') {
    const destroyDig763 = dig763Rec.destroy as () => void;
    s.removers.push(() => destroyDig763.call(dig763Rec));
  }
  if (typeof bot.setControlState === 'function') {
    const rawSetControlState = bot.setControlState.bind(bot);
    const trackedSetControlState = (keyName: string, state: boolean) => {
      if (state) driver._activeControlKeys.add(keyName);
      else driver._activeControlKeys.delete(keyName);
      return rawSetControlState(keyName, state);
    };
    bot.setControlState = trackedSetControlState;
    s.removers.push(() => { if (bot.setControlState === trackedSetControlState) bot.setControlState = rawSetControlState; });
  }

  if (typeof channel?.write !== 'function') return;
  const client = channel;
  const rawWrite = (client.write as (type: string, data?: UnknownRecord, ...rest: unknown[]) => unknown).bind(client);
  const gatedWrite = (type: string, data?: UnknownRecord, ...rest: unknown[]): unknown => {
    const fw = asFallWater(s.fallWater);
    if (fw?.sending && fw.write) return fw.write(rawWrite, type, data, rest);
    if (type === 'window_click') {
      const isSyncProbe = data?.slot === -999 && data?.mode === 5 && data?.stateId === -1;
      const expectedWindowId = bot.currentWindow?.id ?? 0;
      const spawnAllowed = s.allowSpawnSync && !driver.controls.signal.aborted && data?.windowId === 0;
      const write = s.activeWrite;
      const writeAllowed = Boolean(write && !write.signal.aborted && write.epoch === driver.epoch && !driver.controls.signal.aborted);
      if (driver.session !== s || s.ended || data?.windowId !== expectedWindowId || (!spawnAllowed && !writeAllowed)) {
        if (!isSyncProbe && s.activeWindowClick) s.activeWindowClick.blocked = true;
        return false;
      }
      if (!isSyncProbe) {
        const pin = s.activeWindowClick;
        if (!pin) return false;
        if (pin.blocked || pin.pendingOpen || pin.closed) {
          pin.blocked = true;
          return false;
        }
        const liveWin = bot.currentWindow ?? bot.inventory;
        const sameWindow = pin.isPlayer ? !bot.currentWindow : bot.currentWindow === pin.window;
        const sameGen = driver.ledger.windowGeneration === pin.generation;
        if (liveWin !== pin.window || !sameWindow || !sameGen || data?.windowId !== pin.windowId) {
          pin.blocked = true;
          return false;
        }
        const hadSent = pin.sent;
        pin.sent = true;
        if (data?.slot === 0 && typeof pin.armResult === 'function') (pin.armResult as () => void)();
        const sent = rawWrite(type, data, ...rest);
        if (sent === false) { pin.sent = hadSent; pin.blocked = true; }
        return sent;
      } else if (s.activeSyncWindow) {
        const syncPin = asRecord(s.activeSyncWindow);
        const liveWin = bot.currentWindow ?? bot.inventory;
        const sameWindow = syncPin?.isPlayer ? !bot.currentWindow : bot.currentWindow === syncPin?.window;
        const sameGen = driver.ledger.windowGeneration === syncPin?.generation;
        if (liveWin !== syncPin?.window || !sameWindow || !sameGen || data?.windowId !== syncPin?.windowId) {
          return false;
        }
      }
    } else if (type === 'close_window') {
      const expectedWindowId = bot.currentWindow?.id ?? 0;
      const write = s.activeWrite;
      const writeAllowed = Boolean(write && !write.signal.aborted && write.epoch === driver.epoch && !driver.controls.signal.aborted);
      const cleanupAllowed = s.closingWindowId != null && data?.windowId === s.closingWindowId;
      const tracker = s.closingWindowTracker;
      const idMatches = data?.windowId === expectedWindowId || (cleanupAllowed && !bot.currentWindow);
      if (driver.session !== s || s.ended || !idMatches || (!writeAllowed && !cleanupAllowed)) {
        if (tracker) { tracker.sawWrite = true; tracker.failed = true; }
        return false;
      }
      const pin = s.activeWindowClick;
      if (pin && !pin.pendingOpen && !pin.blocked && !pin.isPlayer && data?.windowId === pin.windowId && bot.currentWindow === pin.window) {
        pin.clientClosed = true;
      }
      let sent: unknown;
      try { sent = rawWrite(type, data, ...rest); }
      catch (err) {
        if (tracker) { tracker.sawWrite = true; tracker.failed = true; }
        throw err;
      }
      if (tracker) {
        tracker.sawWrite = true;
        if (sent === false) tracker.failed = true;
      }
      return sent;
    }
    return rawWrite(type, data, ...rest);
  };
  s.gatedWrite = gatedWrite;
  client.write = gatedWrite;
  s.removers.push(() => {
    if (client.write === gatedWrite) client.write = rawWrite;
    if (s.gatedWrite === gatedWrite) s.gatedWrite = null;
  });
}

export function bindWorldAndWindowPackets(ctx: BridgeBindContext): void {
  const { driver, windowTransport, reflexObserver, session: s, bot, channel, proto, on, event, recordCatchWarning } = ctx;

  const invalidateTactical = (pos: unknown, isChunk?: boolean) => {
    const fn = asRecord(s.tactical)?.invalidate;
    if (typeof fn === 'function') (fn as (pos: unknown, isChunk?: boolean) => void).call(s.tactical, pos, isChunk);
  };
  const markWorldMutation = (pos: Vec3Like | null | undefined) => {
    const botPos = bot.entity?.position;
    if (botPos && pos && distance(pos, botPos) <= NEAR_WORLD_MUTATION_RADIUS) s.lastNearWorldMutationAt = Date.now();
    invalidateTactical(pos);
  };
  const markChunkMutation = (cx: number, cz: number) => {
    const botPos = bot.entity?.position;
    if (botPos) {
      const bcx = sectionCoord(botPos.x), bcz = sectionCoord(botPos.z);
      if (Math.abs(cx - bcx) <= NEAR_CHUNK_MUTATION_RADIUS && Math.abs(cz - bcz) <= NEAR_CHUNK_MUTATION_RADIUS) {
        s.lastNearWorldMutationAt = Date.now();
      }
    }
  };
  const syncPatched = new Map<string, { stateId: number | undefined; source: string }>();
  let syncFlushScheduled = false;
  const noteSyncPatch = (k: string, stateId: number | undefined, source: string) => {
    if (!syncFlushScheduled) {
      syncFlushScheduled = true;
      queueMicrotask(() => { syncPatched.clear(); syncFlushScheduled = false; });
    }
    syncPatched.set(k, { stateId, source });
  };
  const captureCellBeforePatch = (pos: Vec3Like): CapturedCellBeforePatch => {
    const dim = bot.game?.dimension ?? 'overworld';
    const existing = driver.containerMemory?.get?.({ epoch: driver.epoch, dimension: dim, pos }) ?? null;
    if (!existing) return { existing: null, prevStateId: null, prevName: null, prevProps: null, dim };
    let prevStateId: number | null = null;
    try {
      const si = driver.worldQuery?.sectionIndex as { getStateId?: (pos: Vec3Like) => number | null | undefined } | undefined;
      if (si && typeof si.getStateId === 'function') prevStateId = si.getStateId(pos) ?? null;
    } catch {
      recordCatchWarning('container_invalidation_section_read_err');
    }
    if (prevStateId == null) {
      try { prevStateId = bot.blockAt?.(vec(pos))?.stateId ?? null; } catch {
        recordCatchWarning('container_invalidation_block_read_err');
      }
    }
    const prevDef = prevStateId != null ? bot.registry?.blocksByStateId?.[prevStateId] : null;
    const prevName = typeof prevDef?.name === 'string' ? normalize(prevDef.name) : null;
    const prevProps = prevDef && prevStateId != null ? (blockProperties(prevDef, prevStateId) as UnknownRecord) : null;
    return { existing, prevStateId, prevName, prevProps, dim };
  };
  const maybeInvalidateContainer = (pos: Vec3Like, nextStateId: number | undefined, preCaptured: CapturedCellBeforePatch | null) => {
    const dim = preCaptured?.dim ?? (bot.game?.dimension ?? 'overworld');
    if (!preCaptured?.existing) {
      driver.containerMemory?.invalidatePos?.({ epoch: driver.epoch, dimension: dim, pos });
      return;
    }
    const { existing, prevName, prevProps } = preCaptured;
    const nextDef = nextStateId != null ? bot.registry?.blocksByStateId?.[nextStateId] : null;
    const nextName = typeof nextDef?.name === 'string' ? normalize(nextDef.name) : null;
    const nextProps = nextDef && nextStateId != null ? (blockProperties(nextDef, nextStateId) as UnknownRecord) : null;
    const knownType = typeof existing.containerType === 'string'
      ? normalize(existing.containerType.replace(/^minecraft:/, ''))
      : null;
    const shouldInvalidate = shouldInvalidateContainerMemory({
      prevName,
      prevProps,
      nextName,
      nextProps,
      knownType,
      partnerPos: existing.partnerPos,
    });
    if (shouldInvalidate) {
      driver.containerMemory?.invalidatePos?.({ epoch: driver.epoch, dimension: dim, pos });
    }
  };
  const patchWorldCell = (pos: Vec3Like, stateId: number | undefined = undefined, preCaptured: CapturedCellBeforePatch | null = null) => {
    const before = preCaptured ?? captureCellBeforePatch(pos);
    markWorldMutation(pos);
    if (typeof driver.worldQuery.patchPos === 'function') driver.worldQuery.patchPos(pos, stateId);
    else driver.worldQuery.invalidatePos(pos, stateId);
    maybeInvalidateContainer(pos, stateId, before);
  };
  const block = (pos: Vec3Like, stateId: number, { skipPatch = false } = {}) => {
    if (!skipPatch) {
      patchWorldCell(pos, stateId);
    }
    const def = bot.registry?.blocksByStateId?.[stateId];
    const name = typeof def?.name === 'string' ? def.name : null;
    if (name) {
      const state = normalize(name), properties: UnknownRecord = blockProperties(def, stateId);
      const k = key(pos);
      asFallWater(s.fallWater)?.controller?.serverBlock?.({ epoch: driver.epoch, dimension: bot.game?.dimension, ...xyz(pos), name, level: properties.level });
      if (!driver.verifier?.isWriteLocked?.(k)) {
        driver.verifier?.confirmGeometryCell?.(pos, { epoch: driver.epoch, dimension: bot.game?.dimension });
      }
      const projected = asRecord(s.projectedPlaces);
      const manualKeys = projected?._manualKeys;
      if (manualKeys instanceof Set) manualKeys.delete(k);
      if (typeof s.navigationMemory?.serverBlock === 'function') {
        s.navigationMemory.serverBlock({ epoch: driver.epoch, pos, stateId, properties, dimension: bot.game?.dimension });
      }
      event('serverBlock', { pos: xyz(pos), state, stateId, rawName: name, properties, dimension: bot.game?.dimension });
    }
  };

  on(bot, 'physicsTick', () => {
    const now = Date.now();
    if (driver.telemetryData.lastTickAt !== null) {
      driver.telemetryData.tickDeltas.push(now - driver.telemetryData.lastTickAt);
      if (driver.telemetryData.tickDeltas.length > 60) driver.telemetryData.tickDeltas.shift();
    }
    driver.telemetryData.lastTickAt = now;
    asFallWater(s.fallWater)?.tick?.(now);
    reflexObserver.tickSmoothGaze(s, bot, now);
    reflexObserver.observeReflex(s, bot, now, event);
    tickSurfaceBuoyancy(driver, s, bot);
  });

  on(channel, 'block_change', (rawP: unknown) => {
    const p = asRecord(rawP);
    driver.telemetryData.blockPackets++;
    const loc = asRecord(p?.location) as Vec3Like | null;
    const typeId = typeof p?.type === 'number' ? p.type : undefined;
    const k = loc ? key(loc) : null;
    const seen = k ? syncPatched.get(k) : null;
    const alreadyPatched = Boolean(seen && seen.source === 'update' && (seen.stateId === typeId || seen.stateId === undefined));
    if (k && !alreadyPatched) noteSyncPatch(k, typeId, 'packet');
    if (loc && typeId !== undefined) block(loc, typeId, { skipPatch: alreadyPatched });
  });

  const parseMultiBlockRecords = (c: Vec3Like | null, records: unknown): UnpackedMultiBlockRecord[] =>
    proto.unpackMultiBlockRecords(c, records);
  const patchMultiBlockPacket = (c: Vec3Like | null, parsed: UnpackedMultiBlockRecord[]) => {
    if (!c) return;
    const unpatched = parsed.filter((r) => {
      const seen = syncPatched.get(key(r.pos));
      return !(seen && (seen.source === 'update' || seen.source === 'packet') && (seen.stateId === r.stateId || seen.stateId === undefined));
    });
    if (unpatched.length > 0) {
      const si = driver.worldQuery?.sectionIndex;
      if (si && typeof si.patchSectionBatch === 'function') {
        const tables = getRegistryTables(bot.registry?.blocksByStateId ?? driver.data.blocksByStateId,
          bot.registry?.blocksByName ?? driver.data.blocksByName, driver.data);
        si.patchSectionBatch(c.x, c.y, c.z, unpatched, tables);
      } else {
        driver.worldQuery.invalidateSection(c.x, c.y, c.z);
      }
      for (const r of unpatched) noteSyncPatch(key(r.pos), r.stateId, 'packet');
    } else if (parsed.length === 0) {
      driver.worldQuery.invalidateSection(c.x, c.y, c.z);
    }
  };
  const prePatchedMultiBlocks = new WeakMap<object, UnpackedMultiBlockRecord[]>();
  const preMultiContainerSnapshots = new WeakMap<object, Array<{ r: UnpackedMultiBlockRecord; before: CapturedCellBeforePatch }>>();
  on(channel, 'multi_block_change', (rawPkt: unknown) => {
    const pkt = asRecord(rawPkt);
    const c = asRecord(pkt?.chunkCoordinates) as Vec3Like | null;
    const parsed = parseMultiBlockRecords(c, pkt?.records);
    if (c && parsed.length > 0) {
      const captured = parsed.map((r) => ({ r, before: captureCellBeforePatch(r.pos) }));
      if (pkt) preMultiContainerSnapshots.set(pkt, captured);
    }
    patchMultiBlockPacket(c, parsed);
    if (pkt) prePatchedMultiBlocks.set(pkt, parsed);
  }, { prepend: true });
  on(channel, 'multi_block_change', (rawPkt: unknown) => {
    const pkt = asRecord(rawPkt);
    driver.telemetryData.blockPackets++;
    const c = asRecord(pkt?.chunkCoordinates) as Vec3Like | null;
    const preParsed = pkt ? prePatchedMultiBlocks.get(pkt) : null;
    if (pkt && preParsed) prePatchedMultiBlocks.delete(pkt);
    const preSnapshots = pkt ? preMultiContainerSnapshots.get(pkt) : null;
    if (pkt && preSnapshots) preMultiContainerSnapshots.delete(pkt);
    const parsed = preParsed ?? parseMultiBlockRecords(c, pkt?.records);
    if (c) {
      const snapshots = preSnapshots ?? parsed.map((r) => ({ r, before: captureCellBeforePatch(r.pos) }));
      if (!preParsed || parsed.length > 0) patchMultiBlockPacket(c, parsed);
      const now = Date.now();
      const botPos = bot.entity?.position;
      if (botPos && parsed.some((r) => distance(r.pos, botPos) <= NEAR_WORLD_MUTATION_RADIUS)) {
        s.lastNearWorldMutationAt = now;
      }
      for (const { r, before } of snapshots) {
        maybeInvalidateContainer(r.pos, r.stateId, before);
      }
    }
    for (const r of parsed) {
      if (c) invalidateTactical(r.pos);
      block(r.pos, r.stateId, { skipPatch: Boolean(c) });
    }
  });

  const purgeProjectedColumn = (cx: number, cz: number, unload = false) => {
    if (unload) {
      driver.verifier?.clearChunk?.(cx, cz);
      driver.emit('chunkUnload', { epoch: driver.epoch, chunkX: cx, chunkZ: cz });
    }
    const projected = asRecord(s.projectedPlaces);
    if (typeof projected?.purgeColumn === 'function') {
      (projected.purgeColumn as (x: number, z: number) => void).call(projected, cx, cz);
    }
    invalidateTactical({ x: cx * 16, z: cz * 16 }, true);
  };
  on(channel, 'unload_chunk', (rawP: unknown) => {
    const p = asRecord(rawP);
    if (p && typeof p.chunkX === 'number' && Number.isFinite(p.chunkX) && typeof p.chunkZ === 'number' && Number.isFinite(p.chunkZ)) {
      s.chunkEventSeq = (s.chunkEventSeq ?? 0) + 1;
      markChunkMutation(p.chunkX, p.chunkZ);
      driver.worldQuery.invalidateColumn(p.chunkX, p.chunkZ);
      driver.containerMemory?.markStaleByChunk?.(p.chunkX, p.chunkZ, driver.epoch, bot.game?.dimension ?? 'overworld');
      purgeProjectedColumn(p.chunkX, p.chunkZ, true);
    }
  });
  const onBlockUpdate = (rawA: unknown, rawB: unknown) => {
    const a = asRecord(rawA) as BlockLike | null;
    const b = asRecord(rawB) as BlockLike | null;
    const p = b?.position ?? a?.position ?? (isVec3Like(a) ? a : null);
    if (!p) return;
    const k = key(p), sid = typeof b?.stateId === 'number' ? b.stateId : undefined;
    const seen = syncPatched.get(k);
    if (seen && seen.source === 'packet' && (seen.stateId === sid || sid === undefined)) return;
    const before: CapturedCellBeforePatch | null = a?.name ? {
      existing: driver.containerMemory?.get?.({ epoch: driver.epoch, dimension: bot.game?.dimension ?? 'overworld', pos: p }) ?? null,
      prevStateId: typeof a.stateId === 'number' ? a.stateId : null,
      prevName: normalize(a.name),
      prevProps: a.getProperties?.() ?? (a.stateId != null && bot.registry?.blocksByStateId?.[a.stateId] ? (blockProperties(bot.registry.blocksByStateId[a.stateId], a.stateId) as UnknownRecord) : null),
      dim: bot.game?.dimension ?? 'overworld',
    } : null;
    noteSyncPatch(k, sid, 'update');
    patchWorldCell(p, sid, before);
  };
  const onColEvent = (rawCorner: unknown, unload = false) => {
    const corner = asRecord(rawCorner);
    if (corner && typeof corner.x === 'number' && Number.isFinite(corner.x) && typeof corner.z === 'number' && Number.isFinite(corner.z)) {
      s.chunkEventSeq = (s.chunkEventSeq ?? 0) + 1;
      const cx = Math.floor(corner.x / 16), cz = Math.floor(corner.z / 16);
      markChunkMutation(cx, cz);
      driver.worldQuery.invalidateColumn(cx, cz);
      if (unload) driver.containerMemory?.markStaleByChunk?.(cx, cz, driver.epoch, bot.game?.dimension ?? 'overworld');
      purgeProjectedColumn(cx, cz, unload);
    }
  };
  on(bot, 'blockUpdate', onBlockUpdate);
  on(bot, 'chunkColumnLoad', (corner: unknown) => onColEvent(corner, false));
  on(bot, 'chunkColumnUnload', (corner: unknown) => onColEvent(corner, true));

  for (const type of ['open_window', 'open_horse_window']) on(channel, type, (rawP: unknown) => {
    const p = asRecord(rawP);
    const windowId = typeof p?.windowId === 'number' ? p.windowId : null;
    reflexObserver.cancelSmoothGaze(s);
    if (windowId != null) driver.ledger.open(windowId);
    const abandoned = s.abandonedWindowOpen;
    if (windowId != null && abandoned && !s.expectingWindowOpen && Date.now() <= abandoned.expiresAt && abandoned.epoch === driver.epoch) {
      s.abandonedWindowOpen = null;
      if (bot.currentWindow?.id === windowId) {
        windowTransport.closeWindowSafely(s, bot, bot.currentWindow);
      } else {
        s.closingOrphanWindow = { id: windowId, generation: driver.ledger.windowGeneration, epoch: driver.epoch, expiresAt: abandoned.expiresAt };
        windowTransport.closeAbandonedPacketWindow(s, bot, windowId);
      }
    }
  }, true);
  on(channel, 'open_window', (rawP: unknown) => {
    const p = asRecord(rawP);
    if (bot.currentWindow && bot.currentWindow.id === p?.windowId) {
      proto.patchSmithingWindow(bot.currentWindow);
    }
  });
  on(channel, 'craft_progress_bar', (rawP: unknown) => {
    const p = asRecord(rawP);
    if (typeof p?.windowId === 'number' && typeof p.property === 'number' && typeof p.value === 'number' &&
        driver.ledger.setWindowProperty(p.windowId, p.property, p.value)) {
      s.windowPropertyReceipt = (s.windowPropertyReceipt ?? 0) + 1;
      driver.emit('windowProperty', { epoch: driver.epoch, windowId: p.windowId, property: p.property, value: p.value, seq: s.windowPropertyReceipt });
    }
  });
  on(bot, 'windowOpen', (rawWin: unknown) => {
    const win = asRecord(rawWin) as WindowLike | null;
    proto.patchSmithingWindow(win);
    if (win && win === bot.currentWindow) driver.ledger.bindWindow(win);
    if (!win || s.expectingWindowOpen) return;
    const now = Date.now();
    const abandonedMatch = Boolean(s.abandonedWindowOpen && now <= s.abandonedWindowOpen.expiresAt && s.abandonedWindowOpen.epoch === driver.epoch);
    const orphanMatch = Boolean(s.closingOrphanWindow && win.id === s.closingOrphanWindow.id &&
      driver.ledger.windowGeneration === s.closingOrphanWindow.generation &&
      s.closingOrphanWindow.epoch === driver.epoch);
    if (abandonedMatch || orphanMatch) {
      if (abandonedMatch) s.abandonedWindowOpen = null;
      if (orphanMatch) s.closingOrphanWindow = null;
      const closed = windowTransport.closeWindowSafely(s, bot, win);
      if (!closed && typeof win.close !== 'function' && typeof bot?.closeWindow !== 'function') {
        if (!orphanMatch) windowTransport.closeAbandonedPacketWindow(s, bot, win.id);
        if (bot.currentWindow === win) {
          bot.currentWindow = null;
          driver.ledger.close(win);
        }
      }
    }
  });
  on(bot, 'windowClose', (rawWin: unknown) => driver.ledger.close(asRecord(rawWin) as WindowLike | null));
  on(channel, 'held_item_slot', (rawPacket: unknown) => {
    const packet = asRecord(rawPacket);
    const slot = packet?.slot ?? packet?.slotId;
    if (typeof slot === 'number' && Number.isInteger(slot) && slot >= 0 && slot <= 8) {
      bot.quickBarSlot = slot;
      if (typeof bot.updateHeldItem === 'function') (bot.updateHeldItem as () => void).call(bot);
    }
    s.quickBarSynced = true;
  });
  for (const [type, bulk] of [['set_slot', false], ['window_items', true]] as const) on(channel, type, (rawPacket: unknown) => {
    const packet = (asRecord(rawPacket) ?? {}) as SlotPacketLike;
    driver.telemetryData.inventoryPackets++;
    const { inventory, armor, crafting } = driver.ledger.apply(bot, packet, bulk);
    windowTransport.captureSlotPacket(s, bot, packet, bulk, Boolean(inventory), Boolean(armor), Boolean(crafting));
    if (inventory) {
      const selected = handSlot(bot), item = driver.ledger.item(selected);
      if (selected != null && (packet.windowId === 0 && (bulk ? (packet.items?.length ?? 0) > selected : packet.slot === selected) ||
        !bulk && packet.windowId === -2 && mapPlayerSetSlot(packet.slot) === selected))
        asFallWater(s.fallWater)?.controller?.serverSlot?.({ epoch: driver.epoch, slot: selected, name: item?.name ?? null, count: item?.count ?? 0 });
    }
    if (inventory) event('serverInventory', { seq: driver.ledger.seq, dimension: bot.game?.dimension });
    if (armor) event('serverEquipment', { seq: driver.ledger.armorSeq });
    if (bulk && packet.windowId === 0 && s.gate) { s.gate.inventory = true; driver.checkSpawn(s); }
  });
}
