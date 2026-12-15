import { isDeepStrictEqual } from 'node:util';
import { handSlot } from '../inventory/player-slots.js';
import { cancelHeldUse, computeLookAngles, sendPositionLookSync, sendUseItem } from '../protocol/input-763.js';
import {
  EFFECT_IDS_1201,
  clientChannel,
  decodeDimensionTypes1201,
  writeClientPacket,
} from '../protocol/protocol-adapter.js';
import { FallWaterReflex } from './fall-water.js';
import {
  isRecord,
  type BlockPolicyLike,
  type DimensionTypeInfo,
  type FallWaterBlock,
  type FallWaterFrame,
  type FallWaterLeaseLike,
  type FallWaterPreemptInfo,
  type FallWaterPrepareRequest,
  type FallWaterReport,
  type FallWaterTiming,
  type FallWaterUseRequest,
  type ReflexBotLike,
  type ReflexEntityLike,
  type ReflexItemStackLike,
  type StopLatchLike,
  type UnknownRecord,
  type Vec3Like,
} from './types.js';

export type { DimensionTypeInfo };

export interface FallWaterSessionLike {
  bot: ReflexBotLike;
  ended?: boolean;
  gate?: { done?: boolean } | null;
  ultrawarm?: unknown;
  dimension?: string | null;
  dimensionType?: unknown;
  fallWaterLevel?: unknown;
  activeWrite?: unknown;
  combat?: unknown;
  shieldRaised?: boolean;
}

export interface FallWaterNavigationPortLike {
  blockPolicy?: BlockPolicyLike | null;
  profile?: string;
  tryAcquireFallWaterLease?: (scope: UnknownRecord) => FallWaterLeaseLike | null | undefined;
  requestFallWaterPreempt?: (info: FallWaterPreemptInfo) => unknown;
}

export interface FallWaterLedgerLike {
  seq: number;
  inventoryStateStale?: boolean;
  slots?: Map<number, ReflexItemStackLike>;
  item: (slot: number) => ReflexItemStackLike | null | undefined;
}

export interface FallWaterDriverLike {
  session: FallWaterSessionLike | null;
  epoch: number;
  stopGeneration?: number;
  halted?: boolean;
  profile?: { name: string };
  autonomy?: { fallWaterReflex?: boolean };
  releaseControlKeys?: (opts?: { abortDig?: boolean }) => boolean;
  stopLatch?: StopLatchLike;
  controls?: { signal: { aborted: boolean } };
  pending?: { size: number };
  prepared?: unknown;
  blockPolicy?: BlockPolicyLike;
  navigationPort?: FallWaterNavigationPortLike | null;
  tryAcquireFallWaterLease?: (scope: UnknownRecord) => FallWaterLeaseLike | null | undefined;
  getFallWaterTimingEnvelope?: (req: {
    epoch: number;
    dimension: string;
    now: number;
    server_tps: number;
    ping_ms: number;
  }) => unknown;
  telemetryData?: { serverTpsSamples: number[]; tickDeltas: number[] };
  ledger?: FallWaterLedgerLike;
  lastFallWaterReport?: FallWaterReport;
  isUltrawarm?: () => unknown;
  snapshot?: () => { ultrawarm?: unknown } | null | undefined;
  worldSnapshot?: (scope: { epoch: number; dimension?: string }) => { readCell: (pos: Vec3Like) => { state?: string } };
  rawBlock?: (pos: Vec3Like) => FallWaterBlock | null | undefined;
}

export interface PlayerInfoLatencyPacket {
  action?: { update_latency?: unknown };
  data?: ReadonlyArray<{ uuid?: string; latency?: number }>;
}

interface SwapRecord {
  src: number;
  dst: number;
  previous: ReflexItemStackLike | null | undefined;
  seq: number;
}

interface PacketCapture {
  type: string;
  outcome: 'notSent' | 'sent' | 'unknown';
}

// 1.20.1's registry keeps minY/height but discards ultrawarm. Retain the
// server's dimension TYPE table, never infer it from a biome or level name.
function readDimensionTypes(codec: unknown): Map<string, DimensionTypeInfo> {
  return decodeDimensionTypes1201(codec);
}

const resolveUltrawarm = (v: unknown): unknown => (isRecord(v) ? v.ultrawarm : v);

const sameStack = (a: ReflexItemStackLike | null | undefined, b: ReflexItemStackLike | null | undefined): boolean =>
  a?.name === b?.name && a?.count === b?.count && isDeepStrictEqual(a?.nbt ?? null, b?.nbt ?? null);

const hasControls = (bot: ReflexBotLike): boolean =>
  ['forward', 'back', 'left', 'right', 'jump', 'sneak', 'sprint'].some(k =>
    bot.getControlState?.(k) ?? bot.controlState?.[k]);

const hasFallPhysicsEffect = (bot: ReflexBotLike, e: ReflexEntityLike): boolean => {
  const effMap = e?.effects;
  if (!isRecord(effMap)) return false;
  const reg = bot.registry?.effectsByName;
  const levId = reg?.levitation?.id ?? EFFECT_IDS_1201.LEVITATION;
  const slowId = reg?.slow_falling?.id ?? EFFECT_IDS_1201.SLOW_FALLING;
  for (const [k, eff] of Object.entries(effMap)) {
    const effRec = isRecord(eff) ? eff : null;
    const id = effRec?.id ?? Number(k);
    const name = typeof effRec?.name === 'string' ? effRec.name.toLowerCase().replace(/^minecraft:/, '') : '';
    if (id === levId || id === slowId || name === 'levitation' || name === 'slow_falling') return true;
  }
  return false;
};

export class MineflayerFallWater {
  driver: FallWaterDriverLike;
  session: FallWaterSessionLike | null;
  controller: FallWaterReflex;
  identity: UnknownRecord;
  lease: FallWaterLeaseLike | null;
  swap: SwapRecord | null;
  pings: Array<{ at: number; ms: number }>;
  fallPeakY: number | null;
  fallPreempted: boolean;
  lastPreemptAt: number | null;
  tpsAt: number | null;
  onAbort: (() => void) | null;
  watchdog: ReturnType<typeof setTimeout> | null;
  sending: PacketCapture | null;
  lastPending: boolean;

  constructor(driver: FallWaterDriverLike, session?: FallWaterSessionLike | null) {
    this.driver = driver;
    this.session = session ?? driver?.session ?? null;
    this.controller = new FallWaterReflex();
    this.identity = {}; // preflight identity, NOT a write capability
    this.lease = null;
    this.swap = null;
    this.pings = [];
    this.fallPeakY = null;
    this.fallPreempted = false;
    this.lastPreemptAt = null;
    this.lastPending = false;
    this.tpsAt = null;
    this.onAbort = null;
    this.watchdog = null;
    this.sending = null;
    this.lastPending = false;
  }

  reset(reason?: string): void {
    this.interrupt(reason);
    this.controller = new FallWaterReflex();
    this.identity = {};
    this.pings = [];
    this.tpsAt = null;
    this.fallPeakY = null;
    this.fallPreempted = false;
    this.lastPreemptAt = null;
    this.lastPending = false;
  }

  ping(packet: PlayerInfoLatencyPacket | null | undefined, now: number): void {
    const bot = this.session?.bot;
    if (!bot || !packet) return;
    const uuid = bot.player?.uuid ?? clientChannel(bot)?.uuid;
    if (!uuid || !packet.action?.update_latency) return;
    const ms = packet.data?.find(p => p.uuid === uuid)?.latency;
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return;
    this.pings.push({ at: now, ms });
    if (this.pings.length > 4) this.pings.shift();
  }

  timing(now: number): FallWaterTiming | null {
    const d = this.driver;
    const t = d.telemetryData;
    const p = this.pings.at(-1);
    const dim = this.session?.bot.game?.dimension;
    if (!dim) return null;

    const deltas = t && t.tickDeltas.length >= 5
      ? t.tickDeltas.slice(-20).sort((a, b) => a - b)
      : null;
    const minDelta = deltas ? deltas[0] : 50;
    const maxDelta = deltas ? deltas[deltas.length - 1] : 50;
    if (deltas && (minDelta < 20 || maxDelta > 120)) return null; // stalled/catching-up simulation

    const hasFreshPing = Boolean(p && now >= p.at && now - p.at <= 35000);
    const hasFreshTps = Boolean(
      t && this.tpsAt != null && now >= this.tpsAt && now - this.tpsAt <= 2500 && t.serverTpsSamples.length > 0,
    );

    if (hasFreshPing && hasFreshTps && deltas && t) {
      const tps = Math.min(...t.serverTpsSamples.slice(-3));
      if (tps > 0 && tps <= 20) {
        const rtt = Math.max(...this.pings.filter(sample => now - sample.at <= 35000).map(sample => sample.ms));
        const scope = { epoch: d.epoch, dimension: dim };
        let bound: unknown = null;
        try { bound = d.getFallWaterTimingEnvelope?.({ ...scope, now, server_tps: tps, ping_ms: rtt }); }
        catch { /* An unavailable host clock cannot tighten the measured fallback. */ }
        // A local host with synchronized server timing may supply an upper bound
        // for the candidate ticks, never a predicted average or a previous epoch.
        const boundRec = isRecord(bound) ? bound : null;
        const boundSampleAt = typeof boundRec?.sampleAt === 'number' ? boundRec.sampleAt : NaN;
        const boundJitter = typeof boundRec?.jitterMs === 'number' ? boundRec.jitterMs : NaN;
        const boundPhase = typeof boundRec?.phaseMs === 'number' ? boundRec.phaseMs : NaN;
        const calibrated = boundRec?.epoch === scope.epoch && boundRec?.dimension === scope.dimension &&
          Number.isFinite(boundSampleAt) && now >= boundSampleAt && now - boundSampleAt <= 2000 &&
          Number.isFinite(boundJitter) && boundJitter >= 0 &&
          Number.isFinite(boundPhase) && boundPhase >= 0;
        return {
          ...scope,
          sampleAt: now,
          server_tps: tps,
          ping_ms: rtt,
          clientTickP95Ms: deltas[Math.ceil(deltas.length * .95) - 1],
          // With no synchronized server clock, budget the entire unknown tick phase.
          // No assumption of a symmetric link: uplink may consume the whole RTT.
          jitterMs: (calibrated ? boundJitter : rtt / 2) + Math.max(50 - minDelta, maxDelta - 50),
          phaseMs: calibrated ? boundPhase : 1000 / tps,
        };
      }
    }

    // Fallback when player_info latency updates or telemetry samples are missing/stale
    // (common on local LAN worlds).
    const rawPing = this.session?.bot.player?.ping;
    const rtt = typeof rawPing === 'number' && Number.isFinite(rawPing) && rawPing >= 0 ? rawPing : 50;
    const latestTps = t?.serverTpsSamples.length ? t.serverTpsSamples.at(-1) : undefined;
    const tps = typeof latestTps === 'number' && Number.isFinite(latestTps) && latestTps > 0 && latestTps <= 20
      ? latestTps
      : 20;
    const clientTickP95Ms = deltas ? deltas[Math.ceil(deltas.length * .95) - 1] : 50;
    return {
      epoch: d.epoch,
      dimension: dim,
      sampleAt: now,
      server_tps: tps,
      ping_ms: rtt,
      clientTickP95Ms,
      jitterMs: Math.max(25, rtt / 2),
      phaseMs: 1000 / tps,
    };
  }

  idle(duringUse = false): boolean {
    const d = this.driver, s = this.session;
    if (!s) return false;
    const b = s.bot, e = b.entity;
    if (!e) return false;
    const ultrawarm = resolveUltrawarm(s.ultrawarm);
    const prePour = this.controller.phase === 'idle' || this.controller.phase === 'prepared';
    return Boolean(
      d.session === s && !s.ended && s.gate?.done && d.autonomy?.fallWaterReflex === true &&
      !d.stopLatch?.halted && !d.controls?.signal.aborted && ultrawarm === false &&
      s.dimensionType === b.game?.dimension && b.game?.gameMode === 'survival' &&
      !s.activeWrite && !(d.pending?.size) && !d.prepared && !s.combat && !s.shieldRaised &&
      !b.currentWindow && !b.inventory?.selectedItem && !d.ledger?.inventoryStateStale &&
      !b.targetDigBlock && (!b.usingHeldItem || duringUse) && !b.vehicle && !e.elytraFlying &&
      (!prePour || !e.isInWater) && !e.isInLava && !e.isInWeb && !hasFallPhysicsEffect(b, e) &&
      !hasControls(b) && !b.jumpQueued,
    );
  }

  valid(duringUse = false): boolean {
    try {
      return this.idle(duringUse) && !!this.lease && !this.lease.signal.aborted &&
        this.lease.guard() !== false;
    } catch { return false; }
  }

  acquire(): boolean {
    if (!this.idle()) return false;
    if (!this.lease) {
      const d = this.driver, scope: UnknownRecord = { epoch: d.epoch, stopGeneration: d.stopGeneration };
      try {
        this.lease = (d.tryAcquireFallWaterLease ? d.tryAcquireFallWaterLease(scope) :
          d.navigationPort?.tryAcquireFallWaterLease?.(scope)) ?? null;
      } catch { return false; } // the actual arbiter can decline a busy or dirty slot
      if (!this.lease) return false;
      this.onAbort = () => this.interrupt('lease_revoked');
      this.lease.signal.addEventListener('abort', this.onAbort, { once: true });
    }
    return this.valid();
  }

  finish(report: FallWaterReport): void {
    const lease = this.lease;
    if (!lease) return;
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = null;
    if (this.onAbort) lease.signal.removeEventListener('abort', this.onAbort);
    this.lease = null;
    let finalReport = report;
    const swapUnconfirmed = Boolean(this.swap && !this.swapConfirmed());
    if (swapUnconfirmed) {
      // An unanswered inventory swap may still execute on the server.
      finalReport = { ...report, action: 'incomplete', effects: 'unknown', reason: 'bucket_swap_unconfirmed' };
    }
    this.swap = null;
    this.driver.lastFallWaterReport = finalReport;
    if (finalReport.effects === 'unknown' && finalReport.leftoverCell && !swapUnconfirmed &&
        finalReport.reason !== 'bucket_swap_unconfirmed') {
      // World-cell uncertainty is fenced in verifier.uncertainCells; reset controller so future falls still work.
      this.controller = new FallWaterReflex();
    }
    lease.release(finalReport);
  }

  interrupt(reason?: string): void {
    this.controller.interrupt(reason);
    this.finish(this.controller.report());
  }

  canWrite(pos: Vec3Like, kind: 'pour' | 'scoop'): boolean {
    const d = this.driver, p = d.navigationPort;
    const dimension = this.session?.bot?.game?.dimension ?? this.session?.dimension ?? 'overworld';
    if (!dimension) return false;
    const request = { pos, dimension, action: kind === 'pour' ? 'place' : 'dig', isTargetEmpty: kind === 'pour' };
    const samePortPolicy = p && p.blockPolicy === d.blockPolicy && p.profile === d.profile?.name;
    const mainAllowed = d.blockPolicy?.checkWrite?.({ ...request, worldProfile: d.profile?.name })?.allowed === true;
    return mainAllowed &&
      (!p || Boolean(samePortPolicy) || p.blockPolicy?.checkWrite?.({ ...request, worldProfile: p.profile })?.allowed === true);
  }

  swapConfirmed(): boolean {
    if (!this.swap) return true;
    const { src, dst, previous, seq } = this.swap, ledger = this.driver.ledger;
    if (!ledger) return false;
    const dstItem = ledger.item(dst);
    return typeof dstItem?.seq === 'number' && dstItem.seq > seq && dstItem.name === 'water_bucket' &&
      dstItem.count === 1 && sameStack(ledger.item(src), previous);
  }

  prepare({ slot }: FallWaterPrepareRequest): 'sent' | 'notSent' | 'unknown' {
    if (!this.acquire() || !this.session || !this.driver.ledger) return 'notSent';
    const { bot } = this.session, ledger = this.driver.ledger, selected = handSlot(bot);
    const item = ledger.item(slot);
    if (item?.name !== 'water_bucket' || item.count !== 1 || !sameStack(bot.inventory?.slots?.[slot], item) ||
      typeof selected !== 'number' || !Number.isInteger(selected)) return 'notSent';
    if (slot >= 36 && slot <= 44) {
      if (slot !== selected) {
        // We verify the actual packet, not the optimistic local quickBarSlot.
        const result = this.capture('held_item_slot', () => bot.setQuickBarSlot?.(slot - 36));
        if (result !== 'sent') return 'notSent';
      }
      return 'sent';
    }
    if (slot < 9 || slot > 35 || !sameStack(bot.inventory?.slots?.[selected], ledger.item(selected))) return 'notSent';
    this.swap = { src: slot, dst: selected, previous: ledger.item(selected), seq: ledger.seq };
    // One vanilla number-key swap. As in Mineflayer's _syncWindow, an obsolete
    // state ID requests full server reconciliation, without an optimistic edit.
    const result = this.capture('window_click', () => writeClientPacket(bot, 'window_click', {
      windowId: 0, stateId: -1, slot, mouseButton: selected - 36, mode: 2, changedSlots: [], cursorItem: { present: false },
    }));
    if (result === 'notSent') this.swap = null;
    return result;
  }

  // The client writer wrapper records acceptance. The gate is open only in
  // this synchronous call, never for unrelated/delayed Mineflayer callbacks.
  capture(type: string, send: () => unknown): 'sent' | 'notSent' | 'unknown' {
    if (!this.valid()) return 'notSent';
    const cap: PacketCapture = { type, outcome: 'notSent' };
    this.sending = cap;
    try { send(); } catch { /* the wrapper distinguishes before/after write */ }
    finally { this.sending = null; }
    return cap.outcome;
  }

  write(raw: (type: string, data: unknown, ...rest: unknown[]) => unknown, type: string, data: unknown, rest: unknown[]): unknown {
    const cap = this.sending;
    if (!cap || cap.type !== type || cap.outcome !== 'notSent') return false;
    // activateItem sets usingHeldItem immediately before the single use packet.
    if (!this.valid(type === 'use_item')) return false;
    cap.outcome = 'unknown';
    const accepted = raw(type, data, ...rest);
    cap.outcome = accepted === false ? 'notSent' : 'sent';
    if (accepted !== false) this.lease?.markFirstInput?.();
    return accepted;
  }

  use({ kind, aim, slot, recheck }: FallWaterUseRequest, frame: FallWaterFrame & { position: Vec3Like }): 'sent' | 'notSent' | 'unknown' {
    if (!this.acquire() || !this.swapConfirmed() || !recheck(Date.now) || !this.session || !this.driver.ledger) return 'notSent';
    const { bot } = this.session, e = bot.entity, ledger = this.driver.ledger;
    if (!e?.position) return 'notSent';
    const expected = kind === 'pour' ? 'water_bucket' : 'bucket';
    const held = (): boolean => handSlot(bot) === slot && ledger.item(slot)?.name === expected && ledger.item(slot)?.count === 1 &&
      bot.heldItem?.name === expected && bot.heldItem?.count === 1;
    if (!held() || typeof bot.activateItem !== 'function') return 'notSent';
    if (kind === 'pour') this.swap = null;
    const p = e.position, dx = aim.x - p.x, dz = aim.z - p.z, dy = aim.y - (p.y + (e.eyeHeight ?? 1.62));
    const poseUnchanged = (): boolean =>
      p.x === frame.position.x && p.y === frame.position.y && p.z === frame.position.z &&
      (e.eyeHeight ?? 1.62) === frame.eyeHeight && (e.onGround === true) === frame.onGround;
    if (!poseUnchanged() || !(dy < 0) || Math.hypot(dx, dy, dz) > 4.85) return 'notSent';
    const { yaw, pitch } = computeLookAngles({ x: p.x, y: p.y + (e.eyeHeight ?? 1.62), z: p.z }, aim);
    // Typed 1.20.1 bucket uses the server's ray, not block_place. TCP order:
    // pin selected hand, send this physics step's feet AND ray, then use once.
    if (this.capture('held_item_slot', () => writeClientPacket(bot, 'held_item_slot', { slotId: slot - 36 })) !== 'sent') return 'notSent';
    if (this.capture('position_look', () => sendPositionLookSync(bot, { position: p, yaw, pitch, onGround: e.onGround === true })) !== 'sent') return 'notSent';
    if (!held() || !poseUnchanged() || !this.valid()) return 'notSent';
    return this.capture('use_item', () => sendUseItem(bot, { hand: 0, instant: true }));
  }

  tick(now: number): FallWaterReport | undefined {
    const d = this.driver, s = this.session;
    if (!s) return undefined;
    const b = s.bot, e = b.entity;
    if (!e?.position || !e.velocity) {
      if (this.lease) this.interrupt('physics_unavailable');
      this.fallPeakY = null;
      this.fallPreempted = false;
      this.lastPreemptAt = null;
      return undefined;
    }
    const enabled = d.autonomy?.fallWaterReflex;
    let ultrawarmCached: unknown;
    let ultrawarmLoaded = false;
    const getUltrawarm = (): unknown => {
      if (ultrawarmLoaded) return ultrawarmCached;
      ultrawarmLoaded = true;
      const rawUltra = s.ultrawarm !== undefined
        ? s.ultrawarm
        : (typeof d.isUltrawarm === 'function' ? d.isUltrawarm() : null);
      if (rawUltra !== null) {
        ultrawarmCached = resolveUltrawarm(rawUltra);
      } else if (typeof d.isUltrawarm !== 'function' && enabled !== false && typeof d.snapshot === 'function') {
        ultrawarmCached = resolveUltrawarm(d.snapshot()?.ultrawarm);
      } else {
        ultrawarmCached = null;
      }
      return ultrawarmCached;
    };
    const findWaterBucketSlot = (): number | undefined => {
      if (d.ledger?.slots) {
        const hs = handSlot(b);
        const hi = hs != null ? d.ledger.item(hs) : null;
        if (hs != null && this.swapConfirmed() && sameStack(hi, b.heldItem) && hi?.name === 'water_bucket' && hi?.count === 1) return hs;
        let found: number | undefined;
        for (const [slot, v] of d.ledger.slots) {
          if (slot < 9 || slot > 44 || v?.name !== 'water_bucket' || v?.count !== 1) continue;
          if (b.inventory?.slots && !sameStack(b.inventory.slots[slot], v)) continue;
          found = slot;
          if (slot >= 36) break;
        }
        return found;
      }
      const hs = handSlot(b);
      if (hs != null && b.heldItem?.name === 'water_bucket' && (b.heldItem.count ?? 1) === 1) return hs;
      const invSlots = b.inventory?.slots;
      if (Array.isArray(invSlots)) {
        let found: number | undefined;
        for (let slot = 9; slot <= 44; slot++) {
          const item = invSlots[slot];
          if (item?.name === 'water_bucket' && (item.count ?? 1) === 1) {
            found = slot;
            if (slot >= 36) break;
          }
        }
        return found;
      }
      return undefined;
    };
    const halted = Boolean(d.halted || d.stopLatch?.halted);
    if (e.onGround === true || e.isInWater || e.isInLava || e.elytraFlying) {
      this.fallPeakY = e.position.y;
      this.fallPreempted = false;
      this.lastPreemptAt = null;
    } else {
      if (this.fallPeakY == null || e.position.y > this.fallPeakY) this.fallPeakY = e.position.y;
      const fallDistance = this.fallPeakY - e.position.y;
      const isFallingDangerously = (fallDistance > 3.0 && e.velocity.y < -0.35) || e.velocity.y < -0.55;
      const throttleElapsed = this.lastPreemptAt == null || now < this.lastPreemptAt || now - this.lastPreemptAt >= 150;
      if (isFallingDangerously && enabled === true && !halted && !this.lease &&
          !e.isInWater && !e.isInLava && !hasFallPhysicsEffect(b, e) && throttleElapsed &&
          getUltrawarm() === false && findWaterBucketSlot() !== undefined) {
        this.fallPreempted = true;
        this.lastPreemptAt = now;
        d.navigationPort?.requestFallWaterPreempt?.({
          epoch: d.epoch ?? 0,
          fallDistance,
          velocityY: e.velocity.y,
          position: { x: e.position.x, y: e.position.y, z: e.position.z },
          controlsHeld: hasControls(b),
          now,
        });
        if (!s.activeWrite && !(d.pending?.size) && !d.prepared && !s.combat) {
          if (typeof d.releaseControlKeys === 'function') {
            try { d.releaseControlKeys({ abortDig: false }); } catch { /* ignore */ }
          } else {
            if (hasControls(b) || b.jumpQueued) {
              b.clearControlStates?.();
              if (b.jumpQueued) b.jumpQueued = false;
            }
            if (s.shieldRaised || b.usingHeldItem) {
              if (b.usingHeldItem && !s.shieldRaised && b.heldItem?.name === 'bow') {
                try { cancelHeldUse(b as Parameters<typeof cancelHeldUse>[0], { isBow: true, currentQuickBarSlot: b.quickBarSlot }); } catch { /* ignore */ }
              } else {
                try { b.deactivateItem?.(); } catch { /* ignore */ }
              }
              s.shieldRaised = false;
              b.usingHeldItem = false;
            }
          }
        }
      }
    }
    if (!s.gate?.done) {
      if (this.lease) this.interrupt('physics_unavailable');
      return undefined;
    }
    const vy = Number.isFinite(e.velocity?.y) ? e.velocity.y : 0;
    const groundedIdle = e.onGround === true && vy >= -0.08;
    // Fast-path: when no fall-water recovery is active and the bot is disabled, grounded, or already in water,
    // skip snapshot creation and per-tick blockAt probes completely.
    if (!this.lease && !this.lastPending && (!enabled || groundedIdle || Boolean(e.isInWater))) {
      return undefined;
    }
    const rawUltra = getUltrawarm();
    const ultrawarm = typeof rawUltra === 'boolean' ? rawUltra : null;
    const heldSlot = enabled ? handSlot(b) : null;
    const held = enabled && heldSlot != null ? d.ledger?.item(heldSlot) : null;
    const heldName = enabled && this.swapConfirmed() && sameStack(held, b.heldItem) ? (held?.name ?? null) : null;
    const bucketSlot = enabled && d.ledger?.slots ? findWaterBucketSlot() : undefined;
    const dim = b.game?.dimension;
    const frame: FallWaterFrame & { position: Vec3Like } = {
      now,
      epoch: d.epoch,
      dimension: dim,
      ultrawarm,
      position: { x: e.position.x, y: e.position.y, z: e.position.z },
      velocity: { x: e.velocity.x, y: e.velocity.y, z: e.velocity.z },
      onGround: e.onGround === true,
      eyeHeight: e.eyeHeight ?? 1.62,
      health: b.health,
      enabled,
      owner: this.identity,
      allowed: this.lease ? this.valid() : Boolean(enabled) && this.idle() && !e.isInWater,
      heldSlot,
      bucketSlot,
      heldName,
      timing: enabled ? this.timing(now) : null,
    };
    let snapshot: { readCell: (pos: Vec3Like) => { state?: string } } | undefined;
    const report = this.controller.tick(frame, {
      blockAt: (pos: Vec3Like) =>
        (snapshot ??= d.worldSnapshot?.({ epoch: d.epoch, dimension: dim }))?.readCell(pos).state === 'known'
          ? d.rawBlock?.(pos) ?? null
          : null,
      canWrite: (pos: Vec3Like, kind: 'pour' | 'scoop') => this.canWrite(pos, kind),
      prepare: (p: FallWaterPrepareRequest) => this.prepare(p),
      use: (p: FallWaterUseRequest) => this.use(p, frame),
    });
    this.lastPending = Boolean(report.pending);
    if (!report.pending) this.finish(report);
    else if (this.lease) {
      if (this.watchdog) this.watchdog.refresh();
      else this.watchdog = setTimeout(() => this.interrupt('physics_stalled'), 500).unref();
    }
    return report;
  }
}
