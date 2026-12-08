import { diffSlotSnapshots } from '../inventory/player-slots.js';
import type { UnknownRecord } from '../protocol/types.js';
import { asRecord, asString } from '../protocol/types.js';
import {
  inScope,
  isPureGainDiff,
  isPureLossDiff,
  itemIdentity,
  sameEntryIgnoringSeq,
  type ExternalInvCaptureHandle,
  type InvTokenEntry,
  type LateMatchResult,
  type PlacementVerifierBodyLike,
  type SlotDiffLike,
  type WriteFenceEntry,
} from './verifier-types.js';

export interface InvTokenPoolHost {
  readonly body: PlacementVerifierBodyLike;
  readonly maxFencedCells: number;
  readonly writes: Map<string, WriteFenceEntry>;
  readonly placements: Set<WriteFenceEntry>;
  readonly externalInvWrites: Set<WriteFenceEntry>;
  nextWriteSeq(): number;
  currentWriteSeq(): number;
  safeBodyDimension(): string | null;
  consumeMatchedResult(res: boolean | LateMatchResult | null | undefined, entry: WriteFenceEntry): boolean;
  completePlacement(entry: WriteFenceEntry, observedFootprint?: boolean): boolean;
}

/**
 * Shared inventory delta token pool coordinating concurrent PlacementVerifier
 * and ActionTxn consumers without double-counting slot debits or losing
 * evidence to simultaneous item pickups.
 */
export class InvTokenPool {
  #host: InvTokenPoolHost;
  #activeExternalCaptures = new Set<ExternalInvCaptureHandle>();
  #externalInvBaseline: Map<number, UnknownRecord> | null = null;
  #unclaimedInvTokens: InvTokenEntry[] = [];
  #externalTokenSeq = 0;
  #slotSnapshotProvider: (() => Map<number, UnknownRecord>) | null = null;
  #lastExternalSnapshotFn: (() => Map<number, UnknownRecord>) | null = null;
  #externalInvListening = false;
  #externalCleanupSeq = 0;

  constructor(host: InvTokenPoolHost) {
    this.#host = host;
  }

  get tokenSeq(): number {
    return this.#externalTokenSeq;
  }

  get slotSnapshotProvider(): (() => Map<number, UnknownRecord>) | null {
    return this.#slotSnapshotProvider;
  }

  setSlotSnapshotProvider(fn: (() => Map<number, UnknownRecord>) | null | undefined): void {
    this.#slotSnapshotProvider = typeof fn === 'function' ? fn : null;
  }

  ensureListeners(): void {
    if (this.#externalInvListening) return;
    this.#externalInvListening = true;
    this.#host.body.on?.('serverInventory', this.#onServerInventory);
    this.#host.body.on?.('inventoryReceipt', this.#onInventoryReceipt);
    this.#host.body.on?.('serverEquipment', this.#onServerEquipment);
  }

  #hasActiveConsumers(): boolean {
    return (
      this.#activeExternalCaptures.size > 0 ||
      this.#host.externalInvWrites.size > 0 ||
      (this.#slotSnapshotProvider != null && this.#host.placements.size > 0)
    );
  }

  maybeDetachListeners(): void {
    if (this.#hasActiveConsumers()) return;
    if (this.#externalInvListening) {
      this.#externalInvListening = false;
      this.#host.body.off?.('serverInventory', this.#onServerInventory);
      this.#host.body.off?.('inventoryReceipt', this.#onInventoryReceipt);
      this.#host.body.off?.('serverEquipment', this.#onServerEquipment);
    }
    if (this.#host.placements.size === 0) {
      this.#externalInvBaseline = null;
      this.#unclaimedInvTokens = [];
      this.#lastExternalSnapshotFn = null;
    }
  }

  seedExternalBaseline(getSlotSnapshot: (() => Map<number, UnknownRecord>) | null | undefined): void {
    if (typeof getSlotSnapshot !== 'function') return;
    this.#lastExternalSnapshotFn = getSlotSnapshot;
    if (this.#externalInvBaseline === null) {
      this.#externalInvBaseline = getSlotSnapshot();
    }
  }

  beginCapture(
    epoch: number,
    getSlotSnapshot: (() => Map<number, UnknownRecord>) | null | undefined,
    {
      writeSeq = null,
      onTokens = null,
    }: {
      writeSeq?: number | null;
      onTokens?: ((ev: UnknownRecord, eventKind: string | null) => void) | null;
    } = {},
  ): ExternalInvCaptureHandle {
    if (epoch !== this.#host.body.epoch) {
      return {
        startTokenSeq: this.#externalTokenSeq,
        writeSeq: writeSeq ?? this.#host.currentWriteSeq(),
        ended: true,
        end() {},
      };
    }
    if (typeof getSlotSnapshot === 'function') {
      this.#lastExternalSnapshotFn = getSlotSnapshot;
    }
    this.ensureListeners();
    if (typeof getSlotSnapshot === 'function') {
      this.collectTokens(getSlotSnapshot);
    }
    const startTokenSeq = this.#externalTokenSeq;
    const assignedSeq = typeof writeSeq === 'number' && Number.isSafeInteger(writeSeq)
      ? writeSeq
      : this.#host.nextWriteSeq();
    const cleanupSeq = this.#externalCleanupSeq;
    const capture: ExternalInvCaptureHandle = {
      startTokenSeq,
      writeSeq: assignedSeq,
      onTokens: typeof onTokens === 'function' ? onTokens : null,
      ended: false,
      end: () => {
        if (capture.ended) return;
        capture.ended = true;
        if (cleanupSeq !== this.#externalCleanupSeq) return;
        this.#activeExternalCaptures.delete(capture);
        this.maybeDetachListeners();
      },
    };
    this.#activeExternalCaptures.add(capture);
    return capture;
  }

  syncTokens(epoch: number, getSlotSnapshot: (() => Map<number, UnknownRecord>) | null | undefined): void {
    if (epoch !== this.#host.body.epoch || typeof getSlotSnapshot !== 'function') return;
    this.#lastExternalSnapshotFn = getSlotSnapshot;
    this.collectTokens(getSlotSnapshot);
  }

  peekTokens({ sinceTokenId = 0 }: { sinceTokenId?: number } = {}): InvTokenEntry[] {
    const byBucket = new Map<string, InvTokenEntry>();
    for (const tok of this.#unclaimedInvTokens) {
      if (tok.used || tok._tokenId <= sinceTokenId) continue;
      const dir = tok.countDelta < 0 ? 'loss' : tok.countDelta > 0 ? 'gain' : 'other';
      const bucketKey = `${tok.slot}:${dir}`;
      if (!byBucket.has(bucketKey)) {
        byBucket.set(bucketKey, tok);
      }
    }
    return [...byBucket.values()];
  }

  claimTokens(tokens: InvTokenEntry[] | null | undefined): void {
    if (!Array.isArray(tokens) || !tokens.length) return;
    const consumedIds = new Set<number>();
    for (const tok of tokens) {
      if (tok && typeof tok === 'object') {
        tok.used = true;
        if (tok._tokenId != null) consumedIds.add(tok._tokenId);
      }
    }
    this.#unclaimedInvTokens = this.#unclaimedInvTokens.filter(
      (t) => !t.used && !consumedIds.has(t._tokenId),
    );
  }

  unclaimTokens(tokens: InvTokenEntry[] | null | undefined): void {
    if (!Array.isArray(tokens) || !tokens.length) return;
    const existingIds = new Set(this.#unclaimedInvTokens.map((t) => t._tokenId));
    for (const tok of tokens) {
      if (tok && typeof tok === 'object') {
        tok.used = false;
        if (!existingIds.has(tok._tokenId)) {
          this.#unclaimedInvTokens.push(tok);
          existingIds.add(tok._tokenId);
        }
      }
    }
    this.#unclaimedInvTokens.sort((a, b) => a._tokenId - b._tokenId);
    const maxTokens = Math.max(64, this.#host.maxFencedCells);
    if (this.#unclaimedInvTokens.length > maxTokens) {
      this.#unclaimedInvTokens = this.#unclaimedInvTokens.filter((t) => !t.used).slice(-maxTokens);
    }
  }

  findPlacementProof(entry: WriteFenceEntry): InvTokenEntry | undefined {
    return this.#unclaimedInvTokens.find((tok) => this.#tokenMatchesPlacement(entry, tok));
  }

  #tokenMatchesPlacement(entry: WriteFenceEntry, tok: InvTokenEntry): boolean {
    if (!tok || tok.used) return false;
    if (tok._tokenId <= (entry.startTokenSeq ?? 0)) return false;
    if (tok.countDelta !== -1) return false;
    if (tok.transformed && tok.after !== null) return false;
    if (itemIdentity(tok.before) !== entry.expectedItem) return false;
    if (!inScope(entry, tok)) return false;
    const effectiveSeq = tok.source === 'inventoryReceipt' && tok.invSeq !== undefined
      ? tok.invSeq
      : tok.packetSeq;
    if (effectiveSeq !== undefined && entry.startSeq !== undefined && effectiveSeq <= entry.startSeq) return false;
    if (entry.receiptScope && !Number.isSafeInteger(effectiveSeq)) return false;
    if (tok.synthetic && tok.before?.count !== entry.before) {
      const coalescedPostSeq =
        effectiveSeq !== undefined &&
        entry.startSeq !== undefined &&
        effectiveSeq > entry.startSeq &&
        typeof tok.before?.count === 'number' &&
        typeof entry.before === 'number';
      if (!coalescedPostSeq) return false;
    }
    return true;
  }

  collectTokens(
    snapshotFn: () => Map<number, UnknownRecord>,
    ev: UnknownRecord | null | undefined = null,
    eventKind: string | null = null,
  ): void {
    const current = snapshotFn();
    if (this.#externalInvBaseline === null) {
      this.#externalInvBaseline = current;
      return;
    }
    const stepDiffs = diffSlotSnapshots(this.#externalInvBaseline, current) as SlotDiffLike[];
    this.#externalInvBaseline = current;
    if (stepDiffs.length === 0) return;

    const epoch = typeof ev?.epoch === 'number' ? ev.epoch : this.#host.body.epoch;
    const dimensionField = ev?.dimension !== undefined ? { dimension: asString(ev.dimension) } : {};
    const hasPacketSeq = typeof ev?.seq === 'number' && Number.isSafeInteger(ev.seq);
    const packetSeq = hasPacketSeq ? (ev?.seq as number) : undefined;
    const invSeq = typeof this.#host.body.authoritativeInventorySeq === 'function'
      ? this.#host.body.authoritativeInventorySeq()
      : packetSeq;

    for (const d of stepDiffs) {
      if (isPureLossDiff(d)) {
        const steps = Math.abs(d.countDelta);
        const startCount = d.before.count ?? 0;
        for (let i = 0; i < steps; i++) {
          const isLastEmpty = d.after === null && i === steps - 1;
          const beforeCount = startCount - i;
          const afterCount = beforeCount - 1;
          this.#unclaimedInvTokens.push({
            ...d,
            before: { ...structuredClone(d.before), count: beforeCount },
            after: isLastEmpty ? null : { ...structuredClone(d.after ?? d.before), count: afterCount },
            countDelta: -1,
            transformed: isLastEmpty,
            epoch,
            ...dimensionField,
            source: eventKind,
            invSeq,
            packetSeq,
            hasPacketSeq,
            _tokenId: ++this.#externalTokenSeq,
            used: false,
          });
        }
        continue;
      }

      if (isPureGainDiff(d)) {
        // Keep prior -1 debit tokens intact so simultaneous item pickups never erase placement evidence.
        this.#unclaimedInvTokens.push({
          ...d,
          before: d.before ? structuredClone(d.before) : null,
          after: structuredClone(d.after),
          countDelta: d.countDelta,
          transformed: d.before === null,
          epoch,
          ...dimensionField,
          source: eventKind,
          invSeq,
          packetSeq,
          hasPacketSeq,
          _tokenId: ++this.#externalTokenSeq,
          used: false,
        });
        continue;
      }

      let cancelledInverse = false;
      for (let i = this.#unclaimedInvTokens.length - 1; i >= 0; i--) {
        const tok = this.#unclaimedInvTokens[i];
        if (tok.used || tok.slot !== d.slot) continue;
        if (sameEntryIgnoringSeq(tok.after, d.before) && sameEntryIgnoringSeq(tok.before, d.after)) {
          this.#unclaimedInvTokens.splice(i, 1);
          cancelledInverse = true;
          break;
        }
      }
      if (cancelledInverse) continue;

      this.#unclaimedInvTokens.push({
        ...d,
        epoch,
        ...dimensionField,
        source: eventKind,
        invSeq,
        packetSeq,
        hasPacketSeq,
        _tokenId: ++this.#externalTokenSeq,
        used: false,
      });
    }
    const maxTokens = Math.max(64, this.#host.maxFencedCells);
    if (this.#unclaimedInvTokens.length > maxTokens) {
      this.#unclaimedInvTokens = this.#unclaimedInvTokens.filter((t) => !t.used).slice(-maxTokens);
    }
  }

  #resolveSnapshotFn(getSlotSnapshot: (() => Map<number, UnknownRecord>) | null = null) {
    if (typeof getSlotSnapshot === 'function') return getSlotSnapshot;
    const snapshotEntry = [...this.#host.externalInvWrites].find(
      (entry) =>
        entry.uncertain &&
        this.#host.writes.get(entry.key) === entry &&
        entry.epoch === this.#host.body.epoch &&
        typeof entry.getSlotSnapshot === 'function',
    );
    return snapshotEntry?.getSlotSnapshot ?? this.#slotSnapshotProvider ?? this.#lastExternalSnapshotFn;
  }

  reconcileAll(
    ev: UnknownRecord | null | undefined,
    getSlotSnapshot: (() => Map<number, UnknownRecord>) | null = null,
    eventKind: string | null = null,
  ): void {
    if (ev?.epoch != null && ev.epoch !== this.#host.body.epoch) return;
    const curDim = this.#host.safeBodyDimension();
    if (ev?.dimension != null && curDim != null && ev.dimension !== curDim) return;
    if (
      eventKind === 'serverInventory' &&
      ev?.seq !== undefined &&
      typeof this.#host.body.authoritativeInventorySeq === 'function' &&
      ev.seq !== this.#host.body.authoritativeInventorySeq()
    ) {
      return;
    }
    const snapshotFn = this.#resolveSnapshotFn(getSlotSnapshot);
    if (typeof snapshotFn === 'function') {
      this.#lastExternalSnapshotFn = snapshotFn;
      this.collectTokens(snapshotFn, ev, eventKind);
    }

    type InvConsumer =
      | { writeSeq: number; kind: 'capture'; target: ExternalInvCaptureHandle }
      | { writeSeq: number; kind: 'external'; target: WriteFenceEntry }
      | { writeSeq: number; kind: 'placement'; target: WriteFenceEntry };

    const consumers: InvConsumer[] = [];
    for (const cap of this.#activeExternalCaptures) {
      if (!cap.ended && typeof cap.onTokens === 'function') {
        consumers.push({ writeSeq: cap.writeSeq, kind: 'capture', target: cap });
      }
    }
    for (const entry of this.#host.externalInvWrites) {
      if (
        entry.uncertain &&
        this.#host.writes.get(entry.key) === entry &&
        entry.epoch === this.#host.body.epoch &&
        typeof entry.onLateInventory === 'function'
      ) {
        consumers.push({ writeSeq: entry.writeSeq, kind: 'external', target: entry });
      }
    }
    for (const entry of this.#host.placements) {
      if (entry.sent && entry.epoch === this.#host.body.epoch) {
        consumers.push({ writeSeq: entry.writeSeq, kind: 'placement', target: entry });
      }
    }
    consumers.sort((a, b) => a.writeSeq - b.writeSeq);

    for (const consumer of consumers) {
      if (consumer.kind === 'capture') {
        if (!consumer.target.ended && consumer.target.onTokens) {
          try { consumer.target.onTokens(ev ?? {}, eventKind); } catch { /* keep active capture resilient */ }
        }
      } else if (consumer.kind === 'external') {
        const target = consumer.target;
        if (this.#host.writes.get(target.key) !== target || target.epoch !== this.#host.body.epoch) continue;
        if (ev?.epoch != null && ev.epoch !== target.epoch) continue;
        if (!target.onLateInventory) continue;
        try {
          const res = target.onLateInventory(ev ?? {}, () =>
            this.peekTokens({ sinceTokenId: target.startTokenSeq ?? 0 }),
          );
          this.#host.consumeMatchedResult(res, target);
        } catch { /* keep fence held if matcher fails */ }
      } else {
        if (this.#host.writes.get(consumer.target.key) === consumer.target) {
          this.#host.completePlacement(consumer.target);
        }
      }
    }
  }

  cleanup(): void {
    this.#externalCleanupSeq++;
    this.#activeExternalCaptures.clear();
    this.#externalInvListening = false;
    this.#externalInvBaseline = null;
    this.#unclaimedInvTokens = [];
    this.#lastExternalSnapshotFn = null;
    this.#host.body.off?.('inventoryReceipt', this.#onInventoryReceipt);
    this.#host.body.off?.('serverInventory', this.#onServerInventory);
    this.#host.body.off?.('serverEquipment', this.#onServerEquipment);
  }

  #onServerInventory = (ev: unknown) => {
    this.reconcileAll(asRecord(ev), null, 'serverInventory');
  };

  #onInventoryReceipt = (ev: unknown) => {
    this.reconcileAll(asRecord(ev), null, 'inventoryReceipt');
  };

  #onServerEquipment = (ev: unknown) => {
    this.reconcileAll(asRecord(ev), null, 'serverEquipment');
  };
}
