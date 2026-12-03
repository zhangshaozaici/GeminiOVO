import { ContractError, ERROR_CODES as E, isValidPoint } from '../contracts/index.js';

const MAX_MILESTONES = 4;
const VALID_MILESTONE_KINDS = new Set(['inventory', 'explore', 'landmark', 'custom']);
const VALID_WAIT_KINDS = new Set(['dawn', 'inventory_delta', 'player_near', 'player_chat', 'timer']);

interface ProjectMilestone {
  id: string;
  title: string;
  kind: string;
  status: string;
  updatedAt: number;
  item?: string;
  target?: number;
  pos?: { x: number; y: number; z: number };
  radius?: number;
  dimension?: string;
  confirmed?: number;
  stallReason?: string;
}

interface ProjectWaitSpec {
  id: string;
  kind: string;
  createdAt: number;
  triggeredAt: number | null;
  item?: string;
  minDelta?: number;
  baselineCount?: number;
  player?: string;
  radius?: number;
  textMatch?: string;
  until?: number;
}

function isPlainObject(v: unknown): v is Record<string, any> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function countInventoryItem(snapshot: any, itemName: string): number {
  if (!snapshot || typeof itemName !== 'string' || !itemName.trim()) return 0;
  const target = itemName.trim().replace(/^minecraft:/, '');
  let total = 0;
  if (Array.isArray(snapshot.inventory)) {
    for (const s of snapshot.inventory) {
      const name = String(s?.name ?? s?.item ?? '').replace(/^minecraft:/, '');
      if (name === target && Number.isFinite(s?.count)) total += s.count;
    }
  } else if (isPlainObject(snapshot.inventory)) {
    for (const [k, v] of Object.entries(snapshot.inventory)) {
      if (k.replace(/^minecraft:/, '') === target && Number.isFinite(v)) total += v as number;
    }
  }
  return total;
}

function horizontalDist(a: any, b: any): number {
  if (!isValidPoint(a) || !isValidPoint(b)) return Infinity;
  const dx = a.x - b.x;
  const dz = a.z - b.z;
  return Math.hypot(dx, dz);
}

function normalizeMilestone(raw: any, idx: number, now: number): ProjectMilestone {
  if (!isPlainObject(raw)) {
    throw new ContractError(E.BAD_ARGUMENT, `Milestone [${idx}] must be an object.`);
  }
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `m${idx + 1}`;
  const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 120) : id;
  const kind = typeof raw.kind === 'string' && VALID_MILESTONE_KINDS.has(raw.kind) ? raw.kind : 'custom';
  const status = ['pending', 'active', 'done', 'deferred'].includes(raw.status) ? raw.status : 'pending';
  const out: ProjectMilestone = { id, title, kind, status, updatedAt: now };
  if (typeof raw.item === 'string' && raw.item.trim()) out.item = raw.item.trim().replace(/^minecraft:/, '');
  if (Number.isSafeInteger(raw.target) && raw.target >= 1) out.target = raw.target;
  if (isValidPoint(raw.pos)) out.pos = { x: Math.floor(raw.pos.x), y: Math.floor(raw.pos.y), z: Math.floor(raw.pos.z) };
  if (Number.isFinite(raw.radius) && raw.radius > 0) out.radius = raw.radius;
  if (typeof raw.dimension === 'string' && raw.dimension.trim()) out.dimension = raw.dimension.trim();
  if (Number.isFinite(raw.confirmed) && raw.confirmed >= 0) out.confirmed = raw.confirmed;
  if (typeof raw.stallReason === 'string' && raw.stallReason.trim()) out.stallReason = raw.stallReason.trim();
  return out;
}

function defaultProject(now = 0): { rev: number; intent: string; reason: string; milestones: ProjectMilestone[]; wait: ProjectWaitSpec | null; updatedAt: number } {
  return {
    rev: 0,
    intent: '',
    reason: '',
    milestones: [],
    wait: null,
    updatedAt: now,
  };
}

/**
 * Unified single-mode project, milestone, and edge-triggered wakeup manager.
 * Emits `decision_needed` and `wait_triggered` at most once per state revision
 * and strictly respects StopLatch and pending owner directives.
 */
export class ProjectManager {
  #memoryStore: any;
  #events: any;
  #getStopLatch: () => any;
  #getWorldKey: () => string;
  #clock: () => number;
  #lastDecisionRev: Map<string, string | number> = new Map();     // worldKey -> last emitted decision_needed rev
  #lastWaitTriggerId: Map<string, string> = new Map();   // worldKey -> last emitted wait id
  #turnStates: Map<string, any> = new Map();          // worldKey -> in-memory turn state
  _localProjects: Map<string, any>;

  constructor({
    memoryStore = null,
    events = null,
    getStopLatch = () => null,
    getWorldKey = () => 'local',
    clock = Date.now,
  }: {
    memoryStore?: any;
    events?: any;
    getStopLatch?: () => any;
    getWorldKey?: () => string;
    clock?: () => number;
  } = {}) {
    this.#memoryStore = memoryStore;
    this.#events = events;
    this.#getStopLatch = getStopLatch;
    this.#getWorldKey = getWorldKey;
    this.#clock = clock;
    this._localProjects = new Map();
  }

  _worldKey(explicit?: string | null): string {
    return typeof explicit === 'string' && explicit.trim()
      ? explicit.trim()
      : (this.#getWorldKey?.() || 'local');
  }

  _loadProject(worldKey?: string | null): any {
    const key = this._worldKey(worldKey);
    if (this.#memoryStore) {
      const stored = this.#memoryStore.getProject(key);
      if (stored) return stored;
    }
    return this._localProjects.get(key) ?? defaultProject(0);
  }

  _saveProject(worldKey: string | null | undefined, project: any): any {
    const key = this._worldKey(worldKey);
    this._localProjects.set(key, structuredClone(project));
    this.#memoryStore?.setProject(key, project);
    return structuredClone(project);
  }

  hasActiveProject(worldKey: string | null = null): boolean {
    const p = this._loadProject(worldKey);
    return Boolean(p.intent || p.milestones.length > 0 || p.wait);
  }

  _isHalted(): boolean {
    return Boolean(this.#getStopLatch?.()?.halted);
  }

  setProject({ worldKey = null, intent = '', reason = '', milestones = undefined, clear = false }: { worldKey?: string | null; intent?: string; reason?: string; milestones?: any[]; clear?: boolean } = {}) {
    const key = this._worldKey(worldKey);
    const now = this.#clock();
    const prev = this._loadProject(key);
    const nextRev = (Number.isSafeInteger(prev.rev) ? prev.rev : 0) + 1;

    if (clear) {
      const cleared = { ...defaultProject(now), rev: nextRev };
      return this._saveProject(key, cleared);
    }

    let nextMilestones = prev.milestones ?? [];
    if (milestones !== undefined) {
      if (!Array.isArray(milestones) || milestones.length > MAX_MILESTONES) {
        throw new ContractError(E.BAD_ARGUMENT, `milestones must be an array of at most ${MAX_MILESTONES} items.`);
      }
      nextMilestones = milestones.map((m, i) => normalizeMilestone(m, i, now));
      const hasActive = nextMilestones.some((m: any) => m.status === 'active');
      if (!hasActive) {
        const firstPending = nextMilestones.find((m: any) => m.status === 'pending');
        if (firstPending) firstPending.status = 'active';
      }
    }

    const next = {
      rev: nextRev,
      intent: typeof intent === 'string' ? intent.trim().slice(0, 200) : (prev.intent ?? ''),
      reason: typeof reason === 'string' ? reason.trim().slice(0, 200) : (prev.reason ?? ''),
      milestones: nextMilestones,
      wait: prev.wait ?? null,
      updatedAt: now,
    };
    const saved = this._saveProject(key, next);
    const curTurn = this.#turnStates.get(key);
    this.#turnStates.set(key, {
      phase: curTurn?.phase ?? (saved.wait && !saved.wait.triggeredAt ? 'waiting' : 'idle'),
      intent: saved.intent || null,
      reason: saved.reason || null,
      trigger: curTurn?.trigger ?? null,
      queue_len: curTurn?.queue_len ?? 0,
      queue_paused: curTurn?.queue_paused ?? false,
      active_job_id: curTurn?.active_job_id ?? null,
      updated_at: now,
    });
    return saved;
  }

  updateTurnState({
    worldKey = null,
    phase = null,
    intent = undefined,
    reason = undefined,
    trigger = undefined,
    queueLen = undefined,
    queuePaused = undefined,
    activeJobId = undefined,
    persistIntent = false,
  }: {
    worldKey?: string | null;
    phase?: string | null;
    intent?: string | null;
    reason?: string | null;
    trigger?: string | null;
    queueLen?: number;
    queuePaused?: boolean;
    activeJobId?: string | null;
    persistIntent?: boolean;
  } = {}) {
    const key = this._worldKey(worldKey);
    const now = this.#clock();
    const project = this._loadProject(key);
    const prev = this.#turnStates.get(key);

    const cleanIntent = typeof intent === 'string' ? intent.trim().slice(0, 120) : undefined;
    const cleanReason = typeof reason === 'string' ? reason.trim().slice(0, 160) : undefined;

    if (persistIntent && (cleanIntent !== undefined || cleanReason !== undefined)) {
      const nextIntent = cleanIntent !== undefined ? cleanIntent : (project.intent ?? '');
      const nextReason = cleanReason !== undefined ? cleanReason : (project.reason ?? '');
      if (nextIntent !== (project.intent ?? '') || nextReason !== (project.reason ?? '')) {
        project.rev = (Number.isSafeInteger(project.rev) ? project.rev : 0) + 1;
        project.intent = nextIntent;
        project.reason = nextReason;
        project.updatedAt = now;
        this._saveProject(key, project);
      }
    }

    const effQueueLen = Number.isSafeInteger(queueLen) && queueLen! >= 0 ? queueLen : (prev?.queue_len ?? 0);
    const effQueuePaused = typeof queuePaused === 'boolean' ? queuePaused : Boolean(prev?.queue_paused);
    const effActiveJobId = activeJobId !== undefined ? activeJobId : (prev?.active_job_id ?? null);
    const validPhase = ['idle', 'acting', 'needs_decision', 'waiting'].includes(phase as string)
      ? phase
      : (effActiveJobId
          ? 'acting'
          : (effQueuePaused
              ? 'needs_decision'
              : (project.wait && !project.wait.triggeredAt ? 'waiting' : 'idle')));
    const effIntent = cleanIntent !== undefined
      ? (cleanIntent || null)
      : (prev?.intent ?? (project.intent || null));
    const effReason = cleanReason !== undefined
      ? (cleanReason || null)
      : (prev?.reason ?? (project.reason || null));
    const effTrigger = trigger !== undefined ? trigger : (prev?.trigger ?? null);

    const nextTurn = {
      phase: validPhase,
      intent: effIntent,
      reason: effReason,
      trigger: effTrigger,
      queue_len: effQueueLen,
      queue_paused: effQueuePaused,
      active_job_id: effActiveJobId,
      updated_at: now,
    };
    this.#turnStates.set(key, nextTurn);
    return this.getTurnState({ worldKey: key });
  }

  getTurnState({ worldKey = null, queueLen = undefined, queuePaused = undefined, activeJobId = undefined }: { worldKey?: string | null; queueLen?: number; queuePaused?: boolean; activeJobId?: string | null } = {}) {
    const key = this._worldKey(worldKey);
    const project = this._loadProject(key);
    const cur = this.#turnStates.get(key);
    const effQueueLen = Number.isSafeInteger(queueLen) && queueLen! >= 0 ? queueLen : (cur?.queue_len ?? 0);
    const effQueuePaused = typeof queuePaused === 'boolean' ? queuePaused : Boolean(cur?.queue_paused);
    const effActiveJobId = activeJobId !== undefined ? activeJobId : (cur?.active_job_id ?? null);
    let phase = cur?.phase ?? (project.wait && !project.wait.triggeredAt ? 'waiting' : 'idle');
    if (effActiveJobId && phase === 'idle') phase = 'acting';
    if (!effActiveJobId && phase === 'acting') {
      phase = effQueuePaused ? 'needs_decision' : (project.wait && !project.wait.triggeredAt ? 'waiting' : 'idle');
    }
    const intent = cur?.intent ?? (project.intent || null);
    const reason = cur?.reason ?? (project.reason || null);
    const trigger = cur?.trigger ?? null;
    return {
      phase,
      ...(intent ? { intent } : {}),
      ...(reason ? { reason } : {}),
      ...(trigger ? { trigger } : {}),
      queue_len: effQueueLen,
      queue_paused: effQueuePaused,
    };
  }

  _syncMilestonesWithSnapshot(project: any, snapshot: any): boolean {
    if (!snapshot || !Array.isArray(project.milestones) || !project.milestones.length) return false;
    let changed = false;
    const now = this.#clock();
    for (const m of project.milestones) {
      if (m.status === 'done') continue;
      if (m.kind === 'inventory' && m.item && Number.isSafeInteger(m.target)) {
        const count = countInventoryItem(snapshot, m.item);
        if (m.confirmed !== count) {
          m.confirmed = count;
          m.updatedAt = now;
          changed = true;
        }
        if (count >= m.target) {
          m.status = 'done';
          m.updatedAt = now;
          changed = true;
        }
      } else if (m.kind === 'explore' && m.pos) {
        const sameDim = !m.dimension || !snapshot.dimension || snapshot.dimension === m.dimension;
        const radius = m.radius ?? 8;
        if (sameDim && horizontalDist(snapshot.pos, m.pos) <= radius) {
          m.status = 'done';
          m.updatedAt = now;
          changed = true;
        }
      }
    }
    if (changed && !project.milestones.some((m: any) => m.status === 'active')) {
      const nextPending = project.milestones.find((m: any) => m.status === 'pending');
      if (nextPending) nextPending.status = 'active';
    }
    return changed;
  }

  getStatus({ worldKey = null, snapshot = null }: { worldKey?: string | null; snapshot?: any } = {}) {
    const key = this._worldKey(worldKey);
    const project = this._loadProject(key);
    if (snapshot && this._syncMilestonesWithSnapshot(project, snapshot)) {
      project.rev = (project.rev ?? 0) + 1;
      project.updatedAt = this.#clock();
      this._saveProject(key, project);
    }
    const world = this.#memoryStore?.getWorldSync(key);
    const now = this.#clock();
    const activeStalls = world
      ? Object.values(world.stalls ?? {}).filter((s: any) => s.stalled && s.deferredUntil > now)
      : [];
    return {
      worldKey: key,
      ...structuredClone(project),
      halted: this._isHalted(),
      activeStalls,
    };
  }

  setWait({ worldKey = null, wait = null, clear = false, snapshot = null, now = this.#clock() }: { worldKey?: string | null; wait?: any; clear?: boolean; snapshot?: any; now?: number } = {}) {
    const key = this._worldKey(worldKey);
    const project = this._loadProject(key);
    project.rev = (project.rev ?? 0) + 1;
    project.updatedAt = now;

    if (clear || wait === null) {
      project.wait = null;
      return this._saveProject(key, project);
    }

    if (!isPlainObject(wait) || !VALID_WAIT_KINDS.has(wait.kind)) {
      throw new ContractError(E.BAD_ARGUMENT, `wait.kind must be one of: ${[...VALID_WAIT_KINDS].join(', ')}.`);
    }

    const waitId = typeof wait.id === 'string' && wait.id.trim()
      ? wait.id.trim()
      : `w_${project.rev}_${now.toString(36)}`;

    const spec: ProjectWaitSpec = {
      id: waitId,
      kind: wait.kind,
      createdAt: now,
      triggeredAt: null,
    };

    if (wait.kind === 'inventory_delta') {
      if (typeof wait.item !== 'string' || !wait.item.trim()) {
        throw new ContractError(E.BAD_ARGUMENT, 'inventory_delta wait requires item.');
      }
      spec.item = wait.item.trim().replace(/^minecraft:/, '');
      spec.minDelta = Number.isSafeInteger(wait.minDelta) && wait.minDelta >= 1 ? wait.minDelta : 1;
      spec.baselineCount = Number.isSafeInteger(wait.baselineCount) && wait.baselineCount >= 0
        ? wait.baselineCount
        : countInventoryItem(snapshot, spec.item);
    } else if (wait.kind === 'player_near') {
      if (typeof wait.player === 'string' && wait.player.trim()) spec.player = wait.player.trim();
      spec.radius = Number.isFinite(wait.radius) && wait.radius > 0 ? wait.radius : 12;
    } else if (wait.kind === 'player_chat') {
      if (typeof wait.player === 'string' && wait.player.trim()) spec.player = wait.player.trim();
      if (typeof wait.textMatch === 'string' && wait.textMatch.trim()) spec.textMatch = wait.textMatch.trim();
    } else if (wait.kind === 'timer') {
      const durationMs = Number.isFinite(wait.durationMs) && wait.durationMs > 0
        ? wait.durationMs
        : (Number.isFinite(wait.seconds) && wait.seconds > 0 ? wait.seconds * 1000 : null);
      if (Number.isFinite(wait.until) && wait.until > 0) spec.until = wait.until;
      else if (durationMs !== null) spec.until = now + durationMs;
      else throw new ContractError(E.BAD_ARGUMENT, 'timer wait requires until, durationMs, or seconds.');
    }

    project.wait = spec;
    return this._saveProject(key, project);
  }

  _buildRecommendedOptions(project: any, { stall = null, trigger = 'job_completed' }: { stall?: any; trigger?: string } = {}): string[] {
    const opts: string[] = [];
    if (stall) {
      opts.push('switch_to_alternate_milestone', 'adjust_location_or_equip', 'set_wait_for_conditions');
    } else if (project.milestones.some((m: any) => m.status === 'active' || m.status === 'pending')) {
      opts.push('continue_next_milestone', 'revise_milestones', 'set_wait');
    } else {
      opts.push('set_next_project_goal', 'retreat_home_or_resupply', 'set_wait');
    }
    if (trigger === 'wait_triggered') opts.unshift('act_on_wakeup');
    return [...new Set(opts)].slice(0, 4);
  }

  emitDecisionNeeded({ worldKey = null, trigger = 'job_completed', confirmedProgress = null, stall = null, advisories = null, hasPendingOwnerDirective = false, queueLen = 0, queuePaused = false, forceEdge = false }: { worldKey?: string | null; trigger?: string; confirmedProgress?: any; stall?: any; advisories?: any; hasPendingOwnerDirective?: boolean; queueLen?: number; queuePaused?: boolean; forceEdge?: boolean } = {}) {
    if (this._isHalted() || hasPendingOwnerDirective || !this.#events) return null;
    const key = this._worldKey(worldKey);
    const project = this._loadProject(key);
    const rev = project.rev ?? 0;
    const edgeKey = forceEdge ? `${rev}:${trigger}:${queuePaused ? 1 : 0}:${queueLen}` : rev;
    if (this.#lastDecisionRev.get(key) === edgeKey) return null;

    this.#lastDecisionRev.set(key, edgeKey);
    const turn = this.updateTurnState({
      worldKey: key,
      phase: 'needs_decision',
      trigger,
      queueLen,
      queuePaused,
      activeJobId: null,
    });
    return this.#events.append('decision_needed', {
      worldKey: key,
      rev,
      trigger,
      intent: turn.intent || project.intent || null,
      reason: turn.reason || project.reason || null,
      milestones: structuredClone(project.milestones),
      queue_len: queueLen,
      queue_paused: Boolean(queuePaused),
      ...(confirmedProgress ? { confirmed_progress: confirmedProgress } : {}),
      ...(stall ? { stall_fingerprint: stall.fingerprint ?? null, stall } : {}),
      ...(Array.isArray(advisories) && advisories.length ? { advisories } : {}),
      recommended_options: this._buildRecommendedOptions(project, { stall, trigger }),
    });
  }

  onJobCompleted({
    worldKey = null,
    result = null,
    plan = null,
    snapshot = null,
    hasPendingOwnerDirective = false,
    stall = null,
    advisories = null,
    emitEvent = true,
    queueLen = 0,
    queuePaused = false,
    trigger: explicitTrigger = null,
  }: {
    worldKey?: string | null;
    job?: any;
    result?: any;
    plan?: any;
    snapshot?: any;
    hasPendingOwnerDirective?: boolean;
    stall?: any;
    advisories?: any;
    emitEvent?: boolean;
    queueLen?: number;
    queuePaused?: boolean;
    trigger?: string | null;
  } = {}) {
    const key = this._worldKey(worldKey);
    const project = this._loadProject(key);
    const now = this.#clock();
    const beforeDone = project.milestones.filter((m: any) => m.status === 'done').length;
    const milestonesChanged = this._syncMilestonesWithSnapshot(project, snapshot);
    const milestoneReached = project.milestones.filter((m: any) => m.status === 'done').length > beforeDone;

    if (stall) {
      const activeMs = project.milestones.find((m: any) => m.status === 'active' || m.status === 'pending');
      if (activeMs) {
        activeMs.status = 'deferred';
        activeMs.stallReason = stall.reason ?? 'stall_deferred';
        activeMs.updatedAt = now;
        const nextPending = project.milestones.find((m: any) => m.status === 'pending');
        if (nextPending) nextPending.status = 'active';
      }
    }

    const active = Boolean(project.intent || project.milestones.length > 0 || stall);
    const needsDecision = Boolean(
      queuePaused ||
      stall ||
      milestoneReached ||
      result?.returned?.status === 'escalate' ||
      plan?.state === 'needs_attention' ||
      plan?.state === 'owner_hold'
    );
    const trigger = explicitTrigger ?? (
      queuePaused ? 'queue_paused'
        : stall ? 'stalled'
          : milestoneReached ? 'milestone_reached'
            : (plan ? 'plan_finished' : 'job_completed')
    );

    const nextPhase = needsDecision
      ? 'needs_decision'
      : (queueLen > 0 ? 'acting' : (project.wait && !project.wait.triggeredAt ? 'waiting' : 'idle'));
    this.updateTurnState({
      worldKey: key,
      phase: nextPhase,
      trigger,
      queueLen,
      queuePaused,
      activeJobId: null,
    });

    const shouldPersist = Boolean(milestonesChanged || stall || (active && emitEvent));
    if (shouldPersist) {
      project.rev = (project.rev ?? 0) + 1;
      project.updatedAt = now;
      this._saveProject(key, project);
    }

    if (!emitEvent && !milestoneReached && !queuePaused && !stall) return null;
    if (!active && !queuePaused && !emitEvent) return null;
    if (this._isHalted() || hasPendingOwnerDirective) return null;
    if (result?.state === 'stopped' && !stall && !queuePaused) return null;
    if (project.wait && !stall && !queuePaused && !milestoneReached) return null;

    const confirmedProgress = result?.returned?.confirmedByItem ?? result?.returned?.confirmed ?? result?.progress?.confirmed ?? null;
    return this.emitDecisionNeeded({
      worldKey: key,
      trigger,
      confirmedProgress,
      stall,
      advisories,
      hasPendingOwnerDirective,
      queueLen,
      queuePaused,
      forceEdge: !shouldPersist,
    });
  }

  evaluateWait({ worldKey = null, snapshot = null, chatEvent = null, now = this.#clock(), hasPendingOwnerDirective = false }: { worldKey?: string | null; snapshot?: any; chatEvent?: any; now?: number; hasPendingOwnerDirective?: boolean } = {}) {
    if (this._isHalted() || hasPendingOwnerDirective || !this.#events) return null;
    const key = this._worldKey(worldKey);
    const project = this._loadProject(key);
    const wait = project.wait;
    if (!wait || wait.triggeredAt) return null;
    if (this.#lastWaitTriggerId.get(key) === wait.id) return null;

    let matched = false;
    let detail = null;

    if (wait.kind === 'dawn' && snapshot) {
      const isDay = snapshot.time?.isDay === true ||
        (Number.isFinite(snapshot.time?.timeOfDay) && snapshot.time.timeOfDay >= 0 && snapshot.time.timeOfDay < 12000) ||
        snapshot.env?.dayPhase === 'day';
      if (isDay) {
        matched = true;
        detail = { timeOfDay: snapshot.time?.timeOfDay ?? null, dayPhase: snapshot.env?.dayPhase ?? 'day' };
      }
    } else if (wait.kind === 'inventory_delta' && snapshot) {
      const cur = countInventoryItem(snapshot, wait.item);
      const delta = cur - (wait.baselineCount ?? 0);
      if (delta >= (wait.minDelta ?? 1)) {
        matched = true;
        detail = { item: wait.item, baseline: wait.baselineCount ?? 0, current: cur, delta };
      }
    } else if (wait.kind === 'player_near' && snapshot && Array.isArray(snapshot.nearby)) {
      const targetPlayer = wait.player ? wait.player.toLowerCase() : null;
      const radius = wait.radius ?? 12;
      const hit = snapshot.nearby.find((e: any) => {
        if (!e || (e.type !== 'player' && e.category !== 'player')) return false;
        const name = String(e.username ?? e.name ?? '');
        if (targetPlayer && name.toLowerCase() !== targetPlayer) return false;
        const dist = Number.isFinite(e.distance) ? e.distance : horizontalDist(snapshot.pos, e.pos);
        return Number.isFinite(dist) && dist <= radius;
      });
      if (hit) {
        matched = true;
        detail = { player: hit.username ?? hit.name ?? null, distance: hit.distance ?? null };
      }
    } else if (wait.kind === 'player_chat' && chatEvent) {
      const sender = String(chatEvent.name ?? '');
      const text = String(chatEvent.text ?? '');
      const playerOk = !wait.player || sender.toLowerCase() === wait.player.toLowerCase();
      const textOk = !wait.textMatch || text.toLowerCase().includes(wait.textMatch.toLowerCase());
      if (playerOk && textOk) {
        matched = true;
        detail = { player: sender, text };
      }
    } else if (wait.kind === 'timer') {
      if (now >= wait.until) {
        matched = true;
        detail = { until: wait.until, now };
      }
    }

    if (!matched) return null;

    this.#lastWaitTriggerId.set(key, wait.id);
    project.wait = null;
    project.rev = (project.rev ?? 0) + 1;
    project.updatedAt = now;
    this._syncMilestonesWithSnapshot(project, snapshot);
    this._saveProject(key, project);

    return this.#events.append('wait_triggered', {
      worldKey: key,
      rev: project.rev,
      wait_id: wait.id,
      kind: wait.kind,
      detail,
      intent: project.intent || null,
      milestones: structuredClone(project.milestones),
      recommended_options: this._buildRecommendedOptions(project, { trigger: 'wait_triggered' }),
    });
  }
}
