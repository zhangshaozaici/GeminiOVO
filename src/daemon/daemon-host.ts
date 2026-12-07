import type { EventLog } from './event-log.js';
import type { CombatTrack, DaemonBodyPortLike, JobQueueEntry, JobRecord, PlanRecord } from './types.js';

export interface DaemonExecutionState {
  jobs: Map<string, JobRecord>;
  plans: Map<string, PlanRecord>;
  jobQueue: JobQueueEntry[];
  active: JobRecord | null;
  queuePaused: boolean;
  queuePauseReason: string | null;
  drainingQueue: boolean;
  maxQueueDepth: number;
  handoverSince: number | null;
  lastQueueFinishMono: number | null;
  bodyReadiness: string | null;
  bodyReadinessReason: string | null;
  lastIssueReason: string | null;
  lastIssueAt: number;
  combatTrack: CombatTrack | null;
}

export interface DaemonRuntimeView {
  getBody: () => DaemonBodyPortLike;
  getEpoch: () => number;
  getState: () => string;
  events: EventLog;
}
