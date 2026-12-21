// Client for the isolated `-Dgeminiovo.acceptance.harness=true` loopback scenario controller.
// NEVER grants cheats or bypasses to the companion; acts strictly as world setup & ground-truth oracle.
import { rawHttpRequest } from './mcp-client.mjs';

export class HarnessClient {
  constructor(endpoint) {
    const parsed = new URL(endpoint.harness_url ?? endpoint.url);
    this.host = parsed.hostname;
    this.port = Number(parsed.port || endpoint.port);
    this.path = endpoint.harness_url ? parsed.pathname : '/acceptance/scenario';
    this.token = endpoint.token;
  }

  async invoke(action, params = {}, { timeoutMs = 20000 } = {}) {
    const res = await rawHttpRequest({
      host: this.host,
      port: this.port,
      path: this.path,
      method: 'POST',
      headers: {
        'Host': `${this.host}:${this.port}`,
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.token}`,
      },
      body: JSON.stringify({ action, params }),
      timeoutMs,
    });
    if (res.status !== 200) {
      throw new Error(
        `Acceptance harness action '${action}' failed (HTTP ${res.status}). ` +
        `Ensure server started with -Dgeminiovo.acceptance.harness=true. Body: ${res.text}`
      );
    }
    const data = JSON.parse(res.text);
    if (!data.ok) {
      throw new Error(`Acceptance harness action '${action}' returned ok=false: ${res.text}`);
    }
    return data;
  }

  resetArena(origin = { x: 0, y: 64, z: 0 }, radius = 24) {
    return this.invoke('reset_arena', { origin, radius });
  }

  bindOwner({ owner_uuid, owner_name = 'AcceptanceOwner', pos = { x: -3, y: 64, z: 0 }, inventory = [] }) {
    return this.invoke('bind_owner', { owner_uuid, owner_name, pos, inventory });
  }

  spawnPlayer({ uuid, name, pos, inventory = [], fill_inventory_with = null }) {
    return this.invoke('spawn_player', { uuid, name, pos, inventory, fill_inventory_with });
  }

  movePlayer(uuid, pos) {
    return this.invoke('move_player', { uuid, pos });
  }

  setBlocks(blocks) {
    return this.invoke('set_blocks', { blocks });
  }

  setCompanionInventory(params) {
    return this.invoke('set_companion_inventory', params);
  }

  playerOpenContainer(player_uuid, pos) {
    return this.invoke('player_open_container', { player_uuid, pos });
  }

  playerTakeFromContainer(player_uuid, pos, item_id, count) {
    return this.invoke('player_take_from_container', { player_uuid, pos, item_id, count });
  }

  playerPickupNearby(player_uuid, pos, radius = 5) {
    return this.invoke('player_pickup_nearby', { player_uuid, pos, radius });
  }

  injectChat(sender_uuid, sender_name, text) {
    return this.invoke('inject_chat', { sender_uuid, sender_name, text });
  }

  spawnNamedEntity(entity_type, name, pos) {
    return this.invoke('spawn_named_entity', { entity_type, name, pos });
  }

  damageCompanion(amount, lethal = false) {
    return this.invoke('damage_companion', { amount, lethal });
  }

  respawnCompanion() {
    return this.invoke('respawn_companion', {});
  }

  packetFault(params) {
    return this.invoke('packet_fault', params);
  }

  inspectTruth(params) {
    return this.invoke('inspect_truth', params);
  }
}

export function countItem(items, itemId) {
  if (!Array.isArray(items)) return 0;
  let total = 0;
  for (const stack of items) {
    if (stack && stack.item_id === itemId && typeof stack.count === 'number') {
      total += stack.count;
    }
  }
  return total;
}

export function posKey(pos) {
  return `${pos.x},${pos.y},${pos.z}`;
}
