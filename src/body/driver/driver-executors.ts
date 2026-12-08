import type { MineflayerDriverHost } from '../driver-types.js';
import { WindowTransport } from '../inventory/window-transport.js';
import { DriverReflexObserver } from '../reflex/driver-reflex-observer.js';
import { EquipExecutor } from '../v5/equip-executor.js';
import { DigAndPlaceDriver } from '../v5/dig-and-place-driver.js';
import { CraftExecutor } from '../v5/craft-executor.js';
import { BotEventBridge } from '../protocol/bot-event-bridge.js';
import { executeUse } from '../v5/use-executor.js';
import { executeWindow, inspectWindow } from '../v5/window-executor.js';
import { executeControl, executeDrop, executeLook, executeWait } from '../v5/control-executor.js';
import { executeMove } from '../v5/move-executor.js';

export type {
  WindowTransport,
  DriverReflexObserver,
  EquipExecutor,
  DigAndPlaceDriver,
  CraftExecutor,
  BotEventBridge,
};

export interface DriverSubsystems {
  windowTransport: WindowTransport;
  reflexObserver: DriverReflexObserver;
  equipExecutor: EquipExecutor;
  digAndPlace: DigAndPlaceDriver;
  craftExecutor: CraftExecutor;
  eventBridge: BotEventBridge;
}

export function createDriverSubsystems(driver: MineflayerDriverHost): DriverSubsystems {
  const windowTransport = new WindowTransport(driver);
  const reflexObserver = new DriverReflexObserver(driver);
  const equipExecutor = new EquipExecutor(driver, windowTransport);
  const digAndPlace = new DigAndPlaceDriver(driver, equipExecutor, reflexObserver);
  const craftExecutor = new CraftExecutor(driver, windowTransport);
  const eventBridge = new BotEventBridge(driver, windowTransport, reflexObserver);
  return {
    windowTransport,
    reflexObserver,
    equipExecutor,
    digAndPlace,
    craftExecutor,
    eventBridge,
  };
}

export {
  executeUse,
  executeWindow,
  inspectWindow,
  executeControl,
  executeDrop,
  executeLook,
  executeWait,
  executeMove,
};
