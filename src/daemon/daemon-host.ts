import type { EventLog } from './event-log.js';

export interface DaemonExecutionState {
  jobs: Map<string, any>;
  plans: Map<string, any>;
  jobQueue: any[];
  active: any;
  queuePaused: boolean;
  queuePauseReason: string | null;
  drainingQueue: boolean;
  maxQueueDepth: number;
  handoverSince: number | null;
  bodyReadiness: string | null;
  bodyReadinessReason: string | null;
  lastIssueReason: string | null;
  lastIssueAt: number;
  combatTrack: { lastHand: unknown; swaps: number } | null;
}

export interface DaemonRuntimeView {
  getBody: () => any;
  getEpoch: () => number;
  getState: () => string;
  events: EventLog;
}
