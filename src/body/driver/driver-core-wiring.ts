import minecraftData from 'minecraft-data';
import { TARGET_MC_VERSION } from '../../contracts/index.js';
import { BlockWritePolicy, OwnerRegistry } from '../../policy/index.js';
import { PlacementVerifier } from '../placement-verifier.js';
import { ActionTxnManager } from '../action-txn.js';
import { ANCHOR_KINDS, AutonomyStack, StopLatch } from '../autonomy-stack.js';
import { PlayerSlots } from '../inventory/player-slots.js';
import { ContainerMemory } from '../inventory/container-memory.js';
import { createPickupController } from '../inventory/pickup.js';
import { WorldQuery } from '../world-query/index.js';
import { TerrainView, verifyNavigationStep } from '../navigation/index.js';
import { SubchunkCache } from '../navigation/terrain.js';
import type {
  CellFenceArg,
  DriverPickupControllerLike,
  MineflayerDriverHost,
  Vec3Like,
} from '../driver-types.js';

export interface DriverCoreWiring {
  blockPolicy: BlockWritePolicy;
  data: MineflayerDriverHost['data'];
  ledger: PlayerSlots;
  verifier: PlacementVerifier;
  actionTxn: ActionTxnManager;
  combatStepEvaluator: (input: Omit<Parameters<typeof verifyNavigationStep>[0], 'terrain'> & { terrain: unknown }) => ReturnType<typeof verifyNavigationStep>;
  stopLatch: StopLatch;
  ownerRegistry: OwnerRegistry;
  autonomy: AutonomyStack;
  containerMemory: ContainerMemory;
  isNavBlocked: (k: string, opts?: CellFenceArg) => boolean;
  isWriteFenced: (k: string, opts?: CellFenceArg) => boolean;
  isCellUncertain: (k: string, opts?: CellFenceArg) => boolean;
  pickupController: DriverPickupControllerLike;
  worldQuery: WorldQuery;
  sharedSubchunkCache: SubchunkCache;
}

export interface CoreWiringHost extends MineflayerDriverHost {
  isNavBlockedCell(k: string, opts?: CellFenceArg): boolean;
  isWriteFencedCell(k: string, opts?: CellFenceArg): boolean;
}

export function createDriverCoreWiring(
  driver: CoreWiringHost,
  profile: MineflayerDriverHost['profile'],
  { blockPolicy, digConfirmTimeoutMs }: { blockPolicy?: BlockWritePolicy; digConfirmTimeoutMs?: number },
): DriverCoreWiring {
  const resolvedPolicy = blockPolicy ?? new BlockWritePolicy(profile.writePolicy);
  if (!blockPolicy) {
    for (const region of profile.writePolicy?.protectedRegions ?? []) {
      resolvedPolicy.addProtectedRegion({ ...region, worldProfile: profile.name });
    }
    for (const zone of profile.writePolicy?.authorizedZones ?? []) {
      resolvedPolicy.addAuthorizedZone({ ...zone, worldProfile: profile.name });
    }
  }
  const data = minecraftData(TARGET_MC_VERSION) as MineflayerDriverHost['data'];
  const ledger = new PlayerSlots();
  const verifier = new PlacementVerifier(driver, { digConfirmTimeoutMs });
  const actionTxn = new ActionTxnManager({ body: driver, placementVerifier: verifier, ledger });
  const combatStepEvaluator: DriverCoreWiring['combatStepEvaluator'] = (input) => {
    const t = input.terrain;
    const navTerrain = t && typeof t === 'object' && typeof (t as Partial<TerrainView>).at === 'function'
      ? (t as TerrainView)
      : null;
    return verifyNavigationStep({ ...input, terrain: navTerrain });
  };
  const stopLatch = new StopLatch();
  const ownerRegistry = new OwnerRegistry({
    owners: (profile.owners as string[] | undefined) ?? [],
    authMode: profile.auth ?? 'offline',
  });
  const autonomy = new AutonomyStack({ stopLatch, worldProfile: profile.name });
  if (profile.baseAnchor) {
    autonomy.setAnchor(ANCHOR_KINDS.BASE, {
      ...profile.baseAnchor,
      worldProfile: profile.name,
      dimension: profile.baseAnchor.dimension ?? 'overworld',
      source: 'profile',
    });
  }
  autonomy.ensureSlotRules();
  const containerMemory = new ContainerMemory({ maxEntries: 64 });
  const isNavBlocked = (k: string, { includePrepared = true, ignorePreparedPacket = null }: CellFenceArg = {}) =>
    driver.isNavBlockedCell(k, { includePrepared, ignorePreparedPacket });
  const isWriteFenced = (k: string, { includePrepared = true, ignorePreparedPacket = null }: CellFenceArg = {}) =>
    driver.isWriteFencedCell(k, { includePrepared, ignorePreparedPacket });
  const isCellUncertain = (k: string, { includePrepared = true, ignorePreparedPacket = null }: CellFenceArg = {}) =>
    driver.isNavBlockedCell(k, { includePrepared, ignorePreparedPacket });
  const pickupController = createPickupController({
    getBot: () => driver.session?.bot ?? null,
    getSession: () => driver.session ?? null,
    getLedger: () => ledger,
    getData: () => data,
    getTerrain: () => driver.terrain(),
    eventEmitter: driver,
    getEpoch: () => driver.epoch,
    getDimension: () => driver.session?.bot?.game?.dimension ?? driver.session?.dimension ?? null,
    getAuthoritativeCount: (name: string) => driver.authoritativeCount(name),
    getSlotSnapshot: () => ledger.snapshotSlots({ includeCrafting: false, includeArmor: false }),
    runNavigation: (goal: unknown, navOpts: unknown, op: Parameters<MineflayerDriverHost['runNavigation']>[2]) => driver.runNavigation(goal, navOpts, op),
    waitForCondition: (op: { guard: () => void; signal: AbortSignal }, pred: () => boolean, ms: number, events: readonly (readonly [unknown, string])[]) =>
      driver.waitForCondition(op, pred, ms, events),
  });
  const worldQuery = new WorldQuery({
    getBot: () => driver.session?.bot ?? null,
    mcData: data,
    rawBlock: (pos: Vec3Like) => (driver.session?.bot ? driver.rawBlock(pos) : null),
    isCellUncertain: (k: string) => driver.isNavBlockedCell(k),
    getEpoch: () => driver.epoch,
    getDimension: () => driver.session?.bot?.game?.dimension ?? driver.session?.dimension ?? 'overworld',
  });
  const sharedSubchunkCache = new SubchunkCache(512);

  return {
    blockPolicy: resolvedPolicy,
    data,
    ledger,
    verifier,
    actionTxn,
    combatStepEvaluator,
    stopLatch,
    ownerRegistry,
    autonomy,
    containerMemory,
    isNavBlocked,
    isWriteFenced,
    isCellUncertain,
    pickupController,
    worldQuery,
    sharedSubchunkCache,
  };
}
