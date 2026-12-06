import type { MiningCache } from './dig-admission.js';

export interface NavEdgeOptions {
  dig?: readonly unknown[];
  place?: readonly unknown[];
  use?: readonly unknown[];
  boxes?: unknown;
  lazyBoxes?: boolean;
  primitive?: unknown;
  outlet?: unknown;
  parkour?: Record<string, unknown>;
  stairJump?: unknown;
  waterLanding?: unknown;
  foothold?: unknown;
  material?: unknown;
  updates?: Map<string, unknown>;
  stackSlot?: unknown;
  tools?: unknown;
  hand?: unknown;
  digTools?: Map<string, unknown>;
  cutWitness?: unknown;
}

export interface NavigationMovementsHost {
  terrain: any;
  spec: any;
  blockPolicy: any;
  worldProfile: any;
  dimension: any;
  memory: any;
  entities: any;
  scaffold: any;
  scaffoldCount: any;
  bridgeSupply: any[];
  avoidDrops: any[];
  placeConfirmTailMs: any;
  digConfirmTailMs: any;
  confirmedBase: any;
  goal: any;
  miningCost: any;
  hasTool: any;
  toolBudget: any;
  oxygenLevel: any;
  airSupply: any;
  helmet: any;
  effects: any;
  lockedCells: any;
  startPos: any;
  graph: any;
  parkourAvailable: boolean;
  sprintAvailable: boolean;
  goalKey: string;
  stockRevision: string;
  denials: Map<string, any>;
  overlays: WeakMap<any, any>;
  miningCache: MiningCache;
  _airBlock: any;
  waterEntryPenalty: number;

  initial(start: any): any;
  stateFor(label: any): NavigationMovementsHost;
  terrainFor(label: any): any;
  stackView(from: any): NavigationMovementsHost;
  forkView(fields?: Record<string, any>): NavigationMovementsHost;
  canEditFrom(): boolean;
  denied(reason: any, pos: any, from?: any): void;
  allowed(action: any, pos: any, empty?: boolean, opts?: Record<string, any>): boolean;
  jumpWitness(t: any, from: any, to: any): any;
  edge(from: any, to: any, kind: any, motion: any, ms: any, opts?: NavEdgeOptions): any;

  groundCandidates(from: any): Generator<any>;
  dryDrop(t: any, from: any, to: any): boolean;
  terrainEdges(from: any, t: any, water: any, blockedOut?: any): Generator<any>;
  parkourEdges(from: any, t: any): Generator<any>;
  stableOutlet(from: any, to: any, primitive?: string): any;
  cutEdges(from: any, blockedCands: any): Generator<any>;
  digPrice(t: any, from: any, pos: any, b: any, tools: any, hand: any, medium?: Record<string, any>): any;
  clearanceEdit(from: any, c: any): any;
  lowerShaft(from: any, t: any): any;
  finishMacro(from: any, sequence: any, fields: any): any;
  bridgeEdge(from: any, macro: any): any;
  shoreEdges(from: any): Generator<any>;
  construction(from: any, canOutlet?: (p: any) => boolean, opts?: Record<string, any>): Generator<any>;
  verticalAscentEdge(label: any): any;
}
