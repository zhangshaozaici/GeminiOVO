import {
  CONNECTION_STATES as C,
  DEFAULT_DEFENSIVE_EDIT_ALLOWANCE,
  ERROR_CODES as E,
  ContractError,
  normalizeError,
} from '../../contracts/index.js';
import { REVOKE_REASONS } from '../action-arbiter.js';
import { safeBodyDimension, safeBodyPos } from '../body-accessors.js';
import { bad, normalizeReconnectConfig } from '../receipt-projector.js';
import {
  asNumber,
  asRecord,
  asString,
  emptyOwnersSetupHint,
  type DaemonBodyPortLike,
  type DaemonEventRecord,
  type ProfileMetaLike,
  type ReconnectConfig,
  type UnknownRecord,
} from '../types.js';
import {
  bindBodyAutonomyStack,
  bindSessionBody,
  unbindSessionBody,
  type ProfileMetaInput,
  type ProfileServiceBundle,
  type SessionCoordinatorHost,
  type SessionGuard,
} from './body-binding.js';

export type { ProfileMetaInput, ProfileServiceBundle, SessionCoordinatorHost, SessionGuard };

const PERMANENT_DISCONNECT_RE = /auth|ban|banned|duplicate|already logged|version|mismatch|whitelist|kick/i;

export class SessionCoordinator {
  readonly guard: SessionGuard;
  readonly reconnectConfig: ReconnectConfig | null;
  private readonly host: SessionCoordinatorHost;

  constructor(host: SessionCoordinatorHost) {
    this.host = host;
    this.reconnectConfig = normalizeReconnectConfig(host.reconnectConfig);
    this.guard = {
      epoch: 0,
      state: C.OFFLINE,
      stopLatch: host.services.stopLatch,
      cleanupChain: Promise.resolve(),
      reconnectTimer: null,
      reconnectAttempts: 0,
      closed: false,
      boundBody: null,
      profile: undefined,
      controller: null,
      connecting: undefined,
      disconnecting: undefined,
      lastDeathMeta: null,
      lastKnownDimension: null,
      phaseWaiters: new Set(),
      admissionWaiters: new Set(),
    };
  }

  bindBodyAutonomy(body: DaemonBodyPortLike = this.host.getBody()): void {
    bindBodyAutonomyStack(this.host, this.guard, body);
  }

  unbindBody(): void {
    unbindSessionBody(this.host, this.guard);
  }

  bindBody(body: DaemonBodyPortLike | null | undefined): void {
    bindSessionBody(this.host, this.guard, body);
  }

  resumeAutonomy(): void {
    this.guard.stopLatch.resumeAutonomy?.();
    const body = this.host.getBody();
    if (typeof body?.resumeAutonomy === 'function') body.resumeAutonomy();
    else body?.driver?.stopLatch?.resumeAutonomy?.();
  }

  syncStopLatch(method: 'stop' | 'cancelTask' | null, now = Date.now(), meta?: UnknownRecord): number {
    const gen =
      method === 'stop'
        ? this.guard.stopLatch.stop(now, meta)
        : method === 'cancelTask'
          ? this.guard.stopLatch.cancelTask(now)
          : this.guard.stopLatch.stopGeneration;
    this.host.getBody()?.setStopGeneration?.(gen, now);
    if (method === 'stop') this.host.onStop?.(gen);
    return gen;
  }

  wakeAdmissionWaiters(): void {
    for (const wake of [...this.guard.admissionWaiters]) wake();
  }

  wakePhaseWaiters(): void {
    for (const wake of [...this.guard.phaseWaiters]) wake();
    this.wakeAdmissionWaiters();
  }

  waitForSpawnLifecycle(): Promise<void> {
    if (this.guard.state === C.READY || this.guard.state === C.OFFLINE || this.guard.disconnecting) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const check = () => {
        if (this.guard.state === C.READY || this.guard.state === C.OFFLINE || this.guard.disconnecting) {
          this.guard.phaseWaiters.delete(check);
          resolve();
        }
      };
      this.guard.phaseWaiters.add(check);
    });
  }

  async waitReflexRecoveryStep(maxMs: number, signal?: AbortSignal): Promise<void> {
    if (maxMs <= 0 || signal?.aborted) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wake: (() => void) | undefined;
    try {
      await new Promise<void>((resolve) => {
        wake = resolve;
        this.guard.admissionWaiters.add(wake);
        signal?.addEventListener('abort', wake, { once: true });
        timer = setTimeout(wake, maxMs);
      });
    } finally {
      clearTimeout(timer);
      if (wake) {
        this.guard.admissionWaiters.delete(wake);
        signal?.removeEventListener('abort', wake);
      }
    }
  }

  executeLocalOwnerHalt(event: DaemonEventRecord | UnknownRecord | null | undefined, msg: UnknownRecord = {}): number {
    const { execState, services } = this.host;
    const now = Date.now();
    const querySeq = asNumber(event?.seq) ?? null;
    const gen = this.syncStopLatch('stop', now, { origin: 'owner_chat', querySeq });
    services.smeltWatch?.onStop('owner_halt', gen);
    services.projectManager?.clearWait?.(this.host.activeWorldKey());
    this.host.clearJobQueue('owner_halt');
    for (const plan of execState.plans.values()) this.host.cancelPlan(plan);
    services.projectManager?.updateTurnState?.({
      worldKey: this.host.activeWorldKey(),
      phase: 'idle',
      trigger: 'owner_halt',
      queueLen: 0,
      queuePaused: false,
      activeJobId: null,
    });
    execState.handoverSince = null;
    this.host.clearWorkAndReturnIntent('owner_halt');
    this.wakeAdmissionWaiters();

    const activeLease = services.arbiter.lease;
    const pausedLease = services.arbiter.pausedLease;
    if (execState.active) this.host.cancelJob(execState.active, { reason: REVOKE_REASONS.STOPPED }).catch(() => {});
    if (activeLease && activeLease !== execState.active?.lease) {
      services.arbiter.revoke(activeLease, { reason: REVOKE_REASONS.STOPPED }).catch(() => {});
    }
    if (pausedLease && pausedLease !== activeLease && pausedLease !== execState.active?.lease) {
      services.arbiter.revoke(pausedLease, { reason: REVOKE_REASONS.STOPPED }).catch(() => {});
    }
    if (!execState.active && !activeLease && !pausedLease && this.guard.state === C.READY && !services.arbiter.dirty) {
      Promise.resolve().then(() => this.host.getBody()?.stopControls?.()).catch(() => {});
    }
    services.events.append(
      'owner_halt',
      {
        ...(querySeq != null ? { query_seq: querySeq } : {}),
        name: msg?.name ?? event?.name ?? null,
        text: event?.text ?? String(msg?.text ?? ''),
        stop_generation: gen,
      },
      { noise: false },
    );
    return gen;
  }

  assertOwnerHaltAcked(clientAckSeq = 0): void {
    if (this.guard.stopLatch.halted && this.guard.stopLatch.haltOrigin === 'owner_chat' && this.guard.stopLatch.haltQuerySeq != null) {
      const haltSeq = this.guard.stopLatch.haltQuerySeq;
      const replied =
        typeof this.host.hasRepliedQuery === 'function'
          ? this.host.hasRepliedQuery(haltSeq)
          : Boolean(this.host.repliedQuerySeqs?.has(haltSeq));
      const acked = clientAckSeq >= haltSeq || replied;
      if (!acked) {
        const events = this.host.services.events;
        const haltRow =
          events.rows.find((r) => r.event.seq === haltSeq)?.event ??
          events.rows.find((r) => r.event.type === 'owner_halt' && r.event.query_seq === haltSeq)?.event;
        const haltQuery = haltRow
          ? { seq: haltSeq, name: haltRow.name ?? null, text: asString(haltRow.text) ?? '', at: haltRow.at, owner_intent: 'stop' }
          : null;
        throw new ContractError(E.INTERRUPTED, 'Owner halt in chat must be acknowledged before starting a new script.', {
          details: {
            reason: 'owner_halt_unacknowledged',
            halt_query_seq: haltSeq,
            ...(haltQuery ? { halt_query: haltQuery, pending_queries: [haltQuery] } : {}),
          },
        });
      }
    }
  }

  applyProfileServices(profile: string): void {
    if (!this.host.resolveProfileServices) return;
    const services = this.host.resolveProfileServices(profile);
    if (!services || typeof services !== 'object') return;
    if (services.owners) this.host.setOwners(services.owners);
    if (services.commandPolicy) this.host.setCommandPolicy(services.commandPolicy);
    if (services.body) {
      this.bindBody(services.body);
    } else {
      const body = this.host.getBody();
      if (services.blockPolicy && body) body.blockPolicy = services.blockPolicy;
      if (services.createDriver && body) body.createDriver = services.createDriver;
    }
  }

  getProfileMeta(profile: string | null | undefined): ProfileMetaLike | null {
    const pm = this.host.profileMeta;
    if (!pm) return null;
    if (pm instanceof Map) return profile ? (pm.get(profile) ?? null) : null;
    const metaObj = asRecord(pm);
    if (metaObj) {
      if (profile && Object.hasOwn(metaObj, profile)) {
        const entry = asRecord(metaObj[profile]);
        if (entry) return entry as ProfileMetaLike;
      }
      if (
        ('autoDefend' in metaObj ||
          'name' in metaObj ||
          'baseAnchor' in metaObj ||
          'home' in metaObj ||
          'defensiveEditAllowance' in metaObj ||
          'allowAutoDrop' in metaObj ||
          'keepItems' in metaObj) &&
        (!metaObj.name || metaObj.name === profile)
      ) {
        return metaObj as ProfileMetaLike;
      }
    }
    return null;
  }

  profileHints(meta: ProfileMetaLike | null = this.getProfileMeta(this.guard.profile)): UnknownRecord {
    const dim = safeBodyDimension(this.host.getBody());
    const memHome =
      !meta?.home && this.guard.profile
        ? this.host.services.memoryStore?.getHome(this.host.activeWorldKey(this.guard.profile), { dimension: dim })
        : null;
    const resolvedHome = meta?.home
      ? { dimension: 'overworld', ...meta.home }
      : memHome
        ? { x: memHome.x, y: memHome.y, z: memHome.z, dimension: memHome.dimension ?? 'overworld' }
        : null;
    return {
      home: resolvedHome,
      ...(!resolvedHome && meta?.baseAnchor ? { baseAnchor: { dimension: 'overworld', ...meta.baseAnchor } } : {}),
      defensiveEditAllowance: meta?.defensiveEditAllowance ?? DEFAULT_DEFENSIVE_EDIT_ALLOWANCE,
    };
  }

  clearReconnectTimer(): void {
    if (this.guard.reconnectTimer) {
      clearTimeout(this.guard.reconnectTimer);
      this.guard.reconnectTimer = null;
    }
  }

  canTransientReconnect(type: string, event: UnknownRecord | null | undefined): boolean {
    if (!this.reconnectConfig || this.guard.closed || this.guard.connecting || !this.guard.profile) return false;
    if (type === 'kicked') return false;
    const reasonText = event?.reason instanceof Error ? event.reason.message : String(event?.reason ?? '');
    if (reasonText && PERMANENT_DISCONNECT_RE.test(reasonText)) return false;
    return this.guard.reconnectAttempts < this.reconnectConfig.maxAttempts;
  }

  scheduleTransientReconnect(): void {
    const attempt = ++this.guard.reconnectAttempts;
    const profile = this.guard.profile;
    const delayMs = Math.min(this.reconnectConfig!.maxDelayMs, this.reconnectConfig!.baseDelayMs * 2 ** (attempt - 1));
    this.disconnect({ preserveReconnect: true })
      .then(() => {
        if (this.guard.closed || this.guard.disconnecting || this.guard.state !== C.OFFLINE || this.guard.connecting) return;
        this.clearReconnectTimer();
        this.guard.reconnectTimer = setTimeout(() => {
          this.guard.reconnectTimer = null;
          if (this.guard.closed || this.guard.disconnecting || this.guard.state !== C.OFFLINE || this.guard.connecting) return;
          Promise.resolve(this.connect(profile!, { fromReconnect: true })).catch(() => {
            if (
              !this.guard.closed &&
              !this.guard.disconnecting &&
              this.guard.state === C.OFFLINE &&
              this.guard.reconnectAttempts < this.reconnectConfig!.maxAttempts
            ) {
              this.scheduleTransientReconnect();
            } else if (!this.guard.disconnecting && this.guard.state === C.OFFLINE) {
              this.guard.controller = null;
            }
          });
        }, delayMs);
        this.guard.reconnectTimer.unref?.();
      })
      .catch(() => {});
  }

  setPhase(state: string): void {
    const { execState, services } = this.host;
    this.guard.state = state;
    if (state === C.READY) {
      const liveReadiness = this.host.getBody()?.readinessState?.();
      execState.bodyReadiness =
        liveReadiness === 'ready/recovering' || liveReadiness === 'recovering' ? 'ready/recovering' : 'ready/available';
    } else {
      execState.bodyReadiness = null;
    }
    execState.bodyReadinessReason = null;
    services.events.append('connection', { state, connectionEpoch: this.guard.epoch });
    if (state === C.READY) {
      this.guard.reconnectAttempts = 0;
      const dim = safeBodyDimension(this.host.getBody());
      if (dim) {
        this.guard.lastKnownDimension = dim;
        this.host.syncDimension(dim);
      }
      try {
        services.sharedMemoryCurator.handleInventory();
        services.ownerChat.handleInventory();
        services.ownerChat.observeCurrentBiome();
      } catch {
        /* ignore: optional spawn facts never delay readiness */
      }
    }
    if (state === C.READY || state === C.OFFLINE) this.wakePhaseWaiters();
  }

  setProfileMeta(profileMeta: ProfileMetaInput): void {
    this.host.profileMeta = profileMeta;
  }

  private connectStatus(profile: string): UnknownRecord {
    const out = this.host.status();
    const activeProfile = asString(out.profile) ?? (profile || null);
    const hint = emptyOwnersSetupHint(this.host.getOwners(), this.getProfileMeta(activeProfile));
    return hint ? { ...out, setup_hint: hint } : out;
  }

  readinessState(): string {
    if (this.guard.state !== C.READY) return this.guard.state;
    return this.host.execState.bodyReadiness === 'ready/recovering' ? 'ready/recovering' : 'ready/available';
  }

  bumpEpoch(lifecycleEvent?: string): void {
    const { execState, services } = this.host;
    services.ownerChat?.resetForEpoch?.();
    services.sharedMemoryCurator?.resetForEpoch?.();
    this.host.onEpochReset?.(lifecycleEvent);
    this.host.clearDiscardedDrops();
    execState.combatTrack = null;
    execState.bodyReadiness = null;
    execState.bodyReadinessReason = null;
    execState.handoverSince = null;
    const nextEpoch = ++this.guard.epoch;
    services.smeltWatch?.onDisconnect(nextEpoch);
    services.ownerProposals?.invalidateForEpoch?.(nextEpoch, lifecycleEvent ?? 'session_changed');
    this.host.getBody().setEpoch?.(nextEpoch);
    services.arbiter.hazardMode?.clear('epoch_change');
    if (lifecycleEvent !== undefined) services.reflex.setEpoch(this.guard.epoch, lifecycleEvent);
    else {
      services.reflex.epoch = this.guard.epoch;
      services.reflex.stack?.setEpoch(this.guard.epoch);
    }
    for (const stack of this.host.autonomyStacks()) {
      if (stack !== services.reflex?.stack) stack.setEpoch?.(this.guard.epoch, lifecycleEvent);
    }
    this.syncStopLatch(null, this.guard.stopLatch.haltedAt ?? Date.now());
    this.wakePhaseWaiters();
  }

  ready(): void {
    if (this.guard.state !== C.READY || this.guard.disconnecting) {
      throw new ContractError(E.NOT_CONNECTED, 'Connect a configured profile and wait for spawn.');
    }
    if (this.host.services.arbiter.dirty) {
      throw new ContractError(E.BODY_DIRTY, 'Body quarantined until a fresh login.');
    }
  }

  connect(
    profile: string,
    { fromReconnect = false, requestId = null }: { fromReconnect?: boolean; requestId?: string | null } = {},
  ): Promise<UnknownRecord> | UnknownRecord {
    const needBeforeConnect = this.guard.state === C.OFFLINE && typeof this.host.beforeConnect === 'function';
    if (!needBeforeConnect && !this.host.profiles.has(profile)) bad('Use a preconfigured local profile name.');
    if (this.guard.disconnecting || (this.guard.state !== C.OFFLINE && this.guard.profile !== profile)) {
      throw new ContractError(E.BODY_BUSY, 'Disconnect before changing profiles.');
    }
    if (this.guard.connecting) return this.guard.connecting;
    if (this.guard.state === C.SPAWNING) throw new ContractError(E.BODY_BUSY, 'The current body is respawning.');
    if (this.guard.state === C.READY) return this.connectStatus(profile);
    if (!fromReconnect) {
      this.clearReconnectTimer();
      this.guard.reconnectAttempts = 0;
    }
    if (!needBeforeConnect) {
      this.applyProfileServices(profile);
    }
    this.guard.profile = profile;
    this.bumpEpoch();
    const epoch = this.guard.epoch;
    const current = () => {
      if (epoch !== this.guard.epoch || this.guard.disconnecting) throw new ContractError(E.EPOCH_STALE, 'Login superseded.');
    };
    this.setPhase(C.CONNECTING);
    const { services } = this.host;
    this.guard.connecting = Promise.resolve()
      .then(async () => {
        current();
        if (needBeforeConnect) {
          await this.host.beforeConnect!(profile);
          current();
          if (!this.host.profiles.has(profile)) bad('Use a preconfigured local profile name.');
          this.applyProfileServices(profile);
        }
        const initialWorldKey = this.host.activeWorldKey(profile);
        const initialProtScope = this.host.activeProtectionWorldScope?.(profile) ?? null;
        const initialProtKey = initialProtScope?.verified ? initialProtScope.worldKey : initialWorldKey;
        const memoryLoad = Promise.all([
          services.memoryStore.load({ worldKey: initialWorldKey, profile }).catch(() => { /* continue connect on memory read error */ }),
          services.worldProtectionStore.loadWorld(initialProtKey).catch(() => { /* continue connect on protection read error */ }),
        ]);
        await this.host.getBody().connect?.(profile, epoch);
        if (
          epoch !== this.guard.epoch ||
          this.guard.disconnecting ||
          this.guard.state === C.OFFLINE ||
          this.guard.profile !== profile
        ) {
          throw new ContractError(E.EPOCH_STALE, 'Login superseded.');
        }
        this.bindBodyAutonomy(this.host.getBody());
        this.syncStopLatch(null);
        this.host.syncProfileAnchorsAndPolicy(profile);
        const convergeWorldMemory = async () => {
          const sameSession = () =>
            epoch === this.guard.epoch &&
            !this.guard.disconnecting &&
            this.guard.state !== C.OFFLINE &&
            this.guard.profile === profile;
          if (!sameSession()) return;
          await memoryLoad;
          if (!sameSession()) return;
          await services.sharedMemoryStore?.loadIndex?.().catch(() => { /* ignore index preload error */ });
          if (!sameSession()) return;
          const resolvedWorldKey = this.host.activeWorldKey(profile);
          const resolvedProtScope = this.host.activeProtectionWorldScope?.(profile) ?? null;
          const loads: Array<Promise<unknown>> = [];
          if (resolvedWorldKey !== initialWorldKey) {
            loads.push(services.memoryStore.loadWorld(resolvedWorldKey).catch(() => { /* ignore world memory load failure */ }));
          }
          if (resolvedProtScope?.verified) {
            loads.push(services.worldProtectionStore.loadWorld(resolvedProtScope.worldKey).catch(() => { /* continue connect on protection read error */ }));
          } else if (resolvedWorldKey !== initialProtKey) {
            loads.push(services.worldProtectionStore.loadWorld(resolvedWorldKey).catch(() => { /* continue connect on protection read error */ }));
          }
          if (loads.length > 0) await Promise.all(loads);
          if (!sameSession()) return;
          this.host.syncProfileAnchorsAndPolicy(profile);
        };
        if (epoch === this.guard.epoch) {
          this.setPhase(C.SPAWNING);
          const spawnWait = Promise.resolve().then(() => this.host.getBody().waitForSpawn?.(epoch));
          let cancelWait: (() => void) | undefined;
          const superseded = new Promise<void>((resolve) => {
            if (this.guard.epoch !== epoch || this.guard.disconnecting || this.guard.state !== C.SPAWNING) return resolve();
            const check = () => {
              if (this.guard.epoch !== epoch || this.guard.disconnecting || this.guard.state !== C.SPAWNING) {
                this.guard.phaseWaiters.delete(check);
                resolve();
              }
            };
            cancelWait = () => {
              this.guard.phaseWaiters.delete(check);
              resolve();
            };
            this.guard.phaseWaiters.add(check);
          });
          try {
            await Promise.race([spawnWait, superseded]);
          } catch (err) {
            if (this.guard.disconnecting || this.guard.state !== C.SPAWNING || this.guard.epoch === epoch) throw err;
          } finally {
            cancelWait?.();
            spawnWait.catch(() => {});
          }
        }
        if (epoch === this.guard.epoch && !this.guard.disconnecting && this.guard.state === C.SPAWNING) {
          await convergeWorldMemory();
          if (epoch === this.guard.epoch && !this.guard.disconnecting && this.guard.state === C.SPAWNING) {
            if (services.arbiter.dirty) {
              await this.disconnect();
              throw new ContractError(E.BODY_DIRTY, 'Body quarantined; disconnect and establish a fresh connection.');
            }
            this.setPhase(C.READY);
            services.trace.record({ cat: 'conn', event: 'connect', request_id: requestId ?? null, ok: true, detail: { profile, fromReconnect } });
            return this.connectStatus(profile);
          }
        }
        await this.waitForSpawnLifecycle();
        await convergeWorldMemory();
        if (this.guard.state !== C.READY || this.guard.disconnecting) {
          throw new ContractError(E.NOT_CONNECTED, 'Connection closed before spawn completed.');
        }
        return this.connectStatus(profile);
      })
      .catch(async (err) => {
        const norm = normalizeError(err);
        services.trace.record({
          cat: 'conn',
          event: 'connect',
          level: 'error',
          request_id: requestId ?? null,
          ok: false,
          reason: norm.code,
          detail: { profile, message: norm.message },
          urgent: true,
        });
        if (!this.guard.disconnecting && this.guard.state !== C.OFFLINE) {
          this.setPhase(C.OFFLINE);
          await Promise.resolve().then(() => this.host.getBody().disconnect?.()).catch(() => {});
        }
        throw err;
      })
      .finally(() => {
        this.guard.connecting = null;
      });
    return this.guard.connecting;
  }

  disconnect({ preserveReconnect = false, requestId = null }: { preserveReconnect?: boolean; requestId?: string | null } = {}): Promise<UnknownRecord> {
    const { execState, services } = this.host;
    if (!preserveReconnect) {
      this.clearReconnectTimer();
      this.guard.reconnectAttempts = 0;
    }
    if (this.guard.disconnecting) return this.guard.disconnecting;
    if (this.guard.state === C.OFFLINE && !execState.active && !services.arbiter.lease && !services.arbiter.pausedLease) {
      this.wakePhaseWaiters();
      services.arbiter.dirty = false;
      if (!preserveReconnect) this.guard.controller = null;
      return Promise.resolve(this.host.status());
    }
    const login = this.guard.connecting;
    services.projectManager?.clearWait?.(this.host.activeWorldKey());
    this.host.clearJobQueue('disconnected');
    this.host.clearWorkAndReturnIntent('disconnect');
    this.host.clearAllAnchors();
    this.bumpEpoch();
    this.setPhase(C.OFFLINE);
    services.trace.record({ cat: 'conn', event: 'disconnect', request_id: requestId ?? null, ok: true, detail: { preserveReconnect }, urgent: true });
    const cleanup = execState.active
      ? Promise.all([this.host.cancelJob(execState.active, { reason: REVOKE_REASONS.STOPPED }), services.arbiter.waitUntilClear()])
      : Promise.all([
          services.arbiter.lease && services.arbiter.revoke(services.arbiter.lease, { reason: REVOKE_REASONS.STOPPED }),
          services.arbiter.pausedLease && services.arbiter.revoke(services.arbiter.pausedLease, { reason: REVOKE_REASONS.STOPPED }),
        ]);
    this.guard.disconnecting = Promise.resolve()
      .then(async () => {
        await cleanup.catch(() => {});
        await this.host.getBody().disconnect?.();
        await login?.catch(() => {});
        services.arbiter.dirty = false;
        this.guard.lastDeathMeta = null;
        this.guard.lastKnownDimension = null;
        if (!preserveReconnect) this.guard.controller = null;
        return this.host.status();
      })
      .finally(() => {
        this.guard.disconnecting = null;
      });
    return this.guard.disconnecting;
  }

  handleLifecycle(e: UnknownRecord = {}): void {
    const { execState, services } = this.host;
    const type = asString(e.type) ?? '';
    if (e.epoch !== this.guard.epoch || this.guard.state === C.OFFLINE || this.guard.disconnecting) return;
    if (type === 'readiness') {
      this.host.listeners.onReadiness(e);
      return;
    }
    if (['end', 'error', 'kicked'].includes(type)) {
      services.trace.record({
        cat: 'conn',
        event: type,
        level: type === 'error' ? 'error' : 'warn',
        ok: false,
        reason: typeof e.reason === 'string' ? e.reason : type,
        urgent: true,
      });
      if (this.canTransientReconnect(type, e)) {
        this.scheduleTransientReconnect();
        return;
      }
      this.disconnect().catch(() => {});
      return;
    }
    if (['death', 'respawn', 'dimension'].includes(type)) {
      const reflexActive = asRecord(asRecord(services.reflex)?.active);
      const lastDeathHint = asRecord(e.lastDeathHint);
      const deathDamage = asRecord(e.deathDamage);
      const body = this.host.getBody();
      const rawCause = e.deathCause ?? e.cause ?? deathDamage?.damageType ?? null;
      const deathCause = type === 'death' ? (typeof rawCause === 'string' && rawCause.trim() ? rawCause : 'unknown') : null;
      const lastActionIssue = type === 'death' ? (execState.lastIssueReason ?? null) : null;
      const activeReflexHazard = type === 'death' ? (reflexActive?.hazard ?? reflexActive?.ruleId ?? null) : null;
      const deathPos = type === 'death' ? (e.deathPos ?? lastDeathHint?.pos ?? safeBodyPos(body) ?? null) : null;
      const deathDimension =
        type === 'death' ? (e.deathDimension ?? lastDeathHint?.dimension ?? safeBodyDimension(body) ?? null) : null;
      services.trace.record({
        cat: 'conn',
        event: type,
        level: type === 'death' ? 'error' : 'info',
        ok: type !== 'death',
        urgent: type === 'death',
        detail:
          e.dimension || deathCause || deathPos || lastActionIssue || activeReflexHazard || deathDamage
            ? {
                ...(e.dimension ? { dimension: e.dimension } : {}),
                ...(deathCause ? { deathCause } : {}),
                ...(lastActionIssue ? { lastActionIssue } : {}),
                ...(activeReflexHazard ? { activeReflexHazard } : {}),
                ...(deathDamage ? { deathDamage } : {}),
                ...(deathPos ? { deathPos } : {}),
                ...(deathDimension ? { deathDimension } : {}),
              }
            : null,
      });
      this.guard.stopLatch.onLifecycle(type);
      this.host.clearJobQueue(type);
      this.host.clearWorkAndReturnIntent(type);
      if ((type === 'death' || type === 'dimension') && execState.active?.plan) execState.active.planCancelled = true;
      services.projectManager?.updateTurnState?.({
        worldKey: this.host.activeWorldKey(),
        phase: type === 'death' ? 'needs_decision' : 'idle',
        trigger: type,
        queueLen: 0,
        queuePaused: false,
        activeJobId: null,
      });
      this.bumpEpoch(type);
      this.setPhase(C.SPAWNING);
      if (type === 'dimension' && e.dimension) this.host.syncDimension(e.dimension);
      services.events.append(
        type,
        {
          connectionEpoch: this.guard.epoch,
          ...(e.dimension ? { dimension: e.dimension } : {}),
          ...(deathCause ? { deathCause } : {}),
          ...(lastActionIssue ? { lastActionIssue } : {}),
          ...(activeReflexHazard ? { activeReflexHazard } : {}),
          ...(deathDamage ? { deathDamage } : {}),
          ...(deathPos ? { deathPos } : {}),
          ...(deathDimension ? { deathDimension } : {}),
        },
        { noise: false },
      );
      const next = this.guard.epoch;
      const activeJob = execState.active;
      const lease = services.arbiter.lease;
      const paused = services.arbiter.pausedLease;
      if (lease && !lease.signal.aborted) lease.controller.abort();
      if (paused && paused !== lease && !paused.signal.aborted) paused.controller.abort();
      const cleanup = this.guard.cleanupChain
        .catch(() => {})
        .then(async () => {
          await Promise.all([
            activeJob && !activeJob.receipt && Promise.resolve(this.host.cancelJob(activeJob, { reason: REVOKE_REASONS.STALE })).catch(() => {}),
            lease && services.arbiter.revoke(lease, { reason: REVOKE_REASONS.STALE }),
            paused && paused !== lease && services.arbiter.revoke(paused, { reason: REVOKE_REASONS.STALE }),
          ]);
        });
      this.guard.cleanupChain = cleanup.catch(() => {});
      if (type === 'death') {
        this.guard.lastDeathMeta = { deathCause, deathPos, dimension: deathDimension };
        cleanup.catch(() => {});
        return;
      }
      const prevDimForEnter = this.guard.lastKnownDimension;
      Promise.all([cleanup, Promise.resolve().then(() => this.host.getBody().waitForSpawn?.(next))])
        .then(() => {
          if (this.guard.epoch !== next || this.guard.state !== C.SPAWNING) return;
          if (services.arbiter.dirty) return this.disconnect();
          this.setPhase(C.READY);
          if (type === 'respawn' && this.guard.lastDeathMeta) {
            const meta = this.guard.lastDeathMeta;
            this.guard.lastDeathMeta = null;
            services.ownerChat?.handleRespawnAfterDeath?.(meta);
          }
          if (type === 'dimension') {
            const snap = (() => {
              try {
                return this.host.getBody().snapshot?.() ?? null;
              } catch {
                return null;
              }
            })();
            const curDim = safeBodyDimension(this.host.getBody()) ?? asString(e.dimension);
            if (curDim) services.ownerChat?.handleDimensionEnter?.({ dimension: curDim, prevDimension: prevDimForEnter, pos: snap?.pos });
          }
        })
        .catch(() => {
          if (this.guard.epoch === next) this.disconnect().catch(() => {});
        });
    }
  }
}
