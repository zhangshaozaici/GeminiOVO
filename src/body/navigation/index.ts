export { TerrainView } from './terrain.js';
export { WorldGeometry, STOP_XZ, STOP_Y } from './work-geometry.js';
export { Locomotion } from './locomotion.js';
export { verifyNavigationStep } from './corridor.js';
export { Goals, GoalSet } from './goals.js';
export { NavigationMovements, routeSpec, EntityIndex } from './movements.js';
export { TripMemory, StuckWatchdog, StallDetector } from './stuck-watchdog.js';
export { JourneyOrchestrator, shouldOrchestrateJourney, estimateJourneyTimeoutMs } from './journey-orchestrator.js';
export { canAdvancePrefix, isAllowedPrefixEditWitness } from './prefix-policy.js';
export { admitDigExpansion } from './dig-admission.js';
export { Executor } from './executor.js';
export { NavigationEngine } from './engine.js';
export type { EngineTiming, EngineHostLike, EngineContextLike, EngineRouteInput } from './engine.js';
export {
  createClimbablePhysics,
  createGuardedPhysicsPlugin,
  getPhysicsProbeStatus,
  installDismountFix,
  probeClimbablePhysicsSource,
  probeMineflayerPhysicsSource,
  type PhysicsProbeReport,
  type PhysicsProbeResult,
  type ProtocolDriftEvent,
} from './dismount-physics.js';
export { StanceGraph } from './stance-graph.js';
export { parkourCandidates, verifyParkour, forecastParkour, forecastBankStep, forecastRunUpHop } from './parkour.js';
export { bridgeCandidates, scaffoldSupply, edgeBrake } from './bridging.js';
