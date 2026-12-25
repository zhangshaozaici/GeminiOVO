import { setTimeout as sleep } from "node:timers/promises";

export async function verifyDynamic({ call, check, command, strategy }) {
  const { x, y: floor, z } = (await call("companion_status")).position;
  const y = floor + 8;
  const pos = { x: x + 2, y, z };
  const coord = [pos.x, y, z].join(" ");
  const inspect = (extra = {}) => call("observe", { scope: "spatial", block_pos: pos, ...extra });
  const fresh = async id => (await call("observe", { scope: "blocks", block_pos: pos,
    radius: 1, vertical_radius: 1, detail: "full", item_filter: "minecraft:" + id })).blocks.blocks
    .find(b => b.pos.x === pos.x && b.pos.y === y && b.pos.z === z);
  const status = () => call("companion_status", { include_metrics: true });
  command("clear @a\nfill " + [x-1,y-1,z-1,x+3,y-1,z+1].join(" ") + " stone\n" +
    "tp @a " + [x+0.5,y,z+0.5].join(" ") + "\ngive @a birch_log 1");
  for (let i = 0; i < 40 && (await status()).position.y !== y; i++) await sleep(100);
  const placed = await call("plan_submit", { request_id: "dynamic-place", wait_s: 10,
    steps: [{ id: "log", type: "place_block", pos, item_id: "minecraft:birch_log", auto_equip: true, face: "up" }],
    budget: { max_ticks: 160, max_steps: 1, place_budget: 1, break_budget: 0 } });
  check(placed.status === "completed", "dynamic fixture placed one support");
  // Confine the water so neighboring flow cannot accidentally deliver a missed inventory update.
  command("fill " + [x+1, y, z-1, x+3, y, z+1].join(" ") + " glass replace air");
  await sleep(250);
  const start = (await status()).metrics;
  check(start.spatial.strategy === strategy.toUpperCase(), "selected refresh strategy is active", { strategy });
  const cursor = (await call("get_events")).cursor;
  const latency = [];
  const measure = async (line, extra) => {
    const issued = (await status()).metrics.timing.forge_tick.count;
    command(line);
    await sleep(extra ? 2500 : 1000);
    const observed = await inspect(extra);
    const detected = observed.spatial.cell.changed_at_tick;
    latency.push(detected < observed.observed_at_tick ? detected - issued : null);
    return observed;
  };
  const issued = (await status()).metrics.timing.forge_tick.count;
  command("setblock " + coord + " stone_slab[type=bottom]");
  await sleep(1000);
  const quiet = await status();
  const { spatial } = await inspect();
  latency.push(spatial.cell.changed_at_tick - issued);
  check(!quiet.active_job_id && spatial.entries.length === 1 && spatial.entries[0].current_status === "changed" &&
    spatial.cell?.status === "known" && spatial.cell.surface_y === y + 0.5 &&
    spatial.cell.changed_at_tick > spatial.entries[0].tick && spatial.cell.changed_at_tick < quiet.metrics.timing.forge_tick.count,
    "an idle companion discovered an external replacement before the first observation");
  const upper = await measure("setblock " + coord + " stone_slab[type=top,waterlogged=true]");
  const direct = await fresh("stone_slab");
  check(direct?.properties.type === "top" && direct.properties.waterlogged === "true" &&
    upper.spatial.cell.properties.type === direct.properties.type && upper.spatial.cell.surface_y === y + 1 &&
    upper.spatial.cell.fluid === "minecraft:water" && !upper.spatial.cell.center_clear &&
    upper.spatial.cell.changed_at_tick < upper.observed_at_tick &&
    upper.spatial.cell.changed_at_tick > spatial.cell.changed_at_tick,
    "same-ID properties, partial support and water agree with a fresh block scan");
  const empty = await measure("setblock " + coord + " barrel");
  const filled = await measure("item replace block " + coord + " container.0 with minecraft:flint 3", { want_delta: true });
  const container = (await call("observe", { scope: "container", block_pos: pos })).container;
  check(container.items.some(i => i.item_id === "minecraft:flint" && i.count === 3) &&
    empty.spatial.cell.block_id === "minecraft:barrel" && filled.spatial.cell.block_id === "minecraft:barrel" &&
    filled.spatial.cell.changed_at_tick > empty.observed_at_tick &&
    (strategy === "events" ? filled.spatial.cell.changed_at_tick === filled.observed_at_tick
      : filled.spatial.cell.changed_at_tick < filled.observed_at_tick) &&
    !JSON.stringify(filled.spatial).includes("flint"),
    "an inventory-only change is detected without exposing the contents in spatial memory");
  const distant = [x+12, y+3, z+5].join(" ");
  const silence = call("get_events", { after: cursor, wait_s: 1.2, wait_mode: "attention" });
  for (let i = 0; i < 8; i++) {
    command("setblock " + distant + (i % 2 ? " air" : " glass"));
    await sleep(75);
  }
  const poll = await silence;
  const stable = await inspect();
  check(!poll.resync_required && !poll.long_poll_busy && !poll.events.length &&
    stable.spatial.cell.changed_at_tick === filled.spatial.cell.changed_at_tick &&
    (await status()).metrics.model_wakeups === start.model_wakeups, "unrelated changes did not wake attention");
  const removed = await measure("setblock " + coord + " air");
  check(removed.spatial.cell.block_id === "minecraft:air" && removed.spatial.cell.center_clear &&
    !("surface_y" in removed.spatial.cell) && removed.spatial.cell.changed_at_tick < removed.observed_at_tick &&
    !await fresh("barrel") && removed.spatial.entries.length === 1 && removed.spatial.entries[0].job_id === placed.job_id,
    "the external removal invalidates support and preserves the single credited write");
  const finish = (await status()).metrics;
  check(finish.spatial.failed_reads === start.spatial.failed_reads && finish.timing.spatial_refresh &&
    latency.every((n, i) => strategy === "events" && i === 3 ? n === null : Number.isInteger(n) && n >= 0),
    "spatial reads and main-thread timings are measurable");
  const results = { strategy, latencyTicks: latency, eventReads: finish.spatial.event_reads - start.spatial.event_reads,
    rechecks: finish.spatial.rechecks - start.spatial.rechecks, ticks: finish.timing.forge_tick.count - start.timing.forge_tick.count,
    refreshP95Ms: finish.timing.spatial_refresh.p95_ms, mainThreadP95Ms: finish.timing.forge_tick.p95_ms };
  console.log("Spatial refresh", results);
  check((strategy === "events" ? results.rechecks === 0 : results.rechecks > 0) &&
    (strategy === "recheck" ? results.eventReads === 0 : results.eventReads > 0),
    "refresh read counts agree with the selected strategy", results);
  const missing = await inspect({ base_id: "lost" });
  check(missing.mode === "full" && missing.spatial.cell.status === "known", "a lost baseline returns fresh facts");
  await call("protection", { action: "set_zone", name: "dynamic", min: pos, max: pos });
  const hidden = await inspect({ base_id: filled.snapshot_id });
  check(hidden.mode === "full" && hidden.spatial.unreadable && hidden.spatial.entries.length === 0 &&
    hidden.spatial.cell.status === "unreadable" && !("block_id" in hidden.spatial.cell),
    "revoking access suppresses old writes and the live fact even with an earlier baseline");
  await call("protection", { action: "remove_zone", name: "dynamic" });
  // A remote chunk has no player or spawn ticket. Querying it must never force it back into memory.
  const remote = { x: 6400, y: 80, z: 6400 };
  const atRemote = async () => (await inspect({ block_pos: remote })).spatial.cell;
  const waitForChunk = async status => {
    for (let i = 0; i < 60; i++) {
      const cell = await atRemote();
      if (cell.status === status) return cell;
      await sleep(150);
    }
    throw Error("remote chunk did not become " + status);
  };
  check((await atRemote()).status === "unloaded", "a never-loaded cell remains unknown");
  command("forceload add 6400 6400");
  await waitForChunk("known");
  command("setblock 6400 80 6400 stone");
  await sleep(300);
  const old = await atRemote();
  command("forceload remove 6400 6400");
  const gone = await waitForChunk("unloaded");
  check(old.block_id === "minecraft:stone" && !("block_id" in gone) && !("surface_y" in gone),
    "unloading discards the current block and support");
  command("forceload add 6400 6400");
  const loaded = await waitForChunk("known");
  check(loaded.block_id === "minecraft:stone" && loaded.changed_at_tick > old.changed_at_tick,
    "a loaded chunk starts a new baseline on demand");
  command("forceload remove 6400 6400");
}
