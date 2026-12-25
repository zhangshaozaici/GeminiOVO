import { setTimeout as sleep } from "node:timers/promises";

export async function verifyRouteCost({ call, check, command }) {
  const status = () => call("companion_status", { include_metrics: true });
  const { x, y: base, z } = (await status()).position;
  const y = base + 12;
  const p = (dx, dy = 0, dz = 0) => ({ x: x + dx, y: y + dy, z: z + dz });
  const at = (...d) => Object.values(p(...d)).join(" ");
  const same = (a, b) => a.x === b.x && a.y === b.y && a.z === b.z;
  const block = async (name, pos) => (await call("observe", { scope: "blocks", block_pos: pos,
    radius: 1, vertical_radius: 1, detail: "full", item_filter: "minecraft:" + name })).blocks.blocks
    .some(b => same(b.pos, pos));
  const count = async name => (await call("observe", { scope: "inventory", item_filter: "minecraft:" + name }))
    .inventory.reduce((total, entry) => total + entry.count, 0);
  const ready = async predicate => {
    for (let i = 0; i < 60; i++) {
      if (same((await status()).position, p(0)) && await predicate()) return;
      await sleep(50);
    }
    throw Error("Route fixture did not settle");
  };
  const start = `tp @a ${x + 0.5} ${y} ${z + 0.5} -90 0`;
  const walk = dx => ({ id: "go", type: "move_to", pos: p(dx), range: 0.5 });
  async function run(id, steps, breaks = 0, places = 0) {
    const before = (await status()).metrics;
    const result = await call("plan_submit", { request_id: "route-" + id, steps, wait_s: 18,
      budget: { max_steps: steps.length, max_ticks: 340, break_budget: breaks, place_budget: places } });
    const { metrics, position } = await status();
    const job = await call("plan_query", { job_id: result.job_id });
    const ops = job.receipt.operations.filter(op => op.effects === "confirmed").map(op => op.kind);
    const sample = { ticks: metrics.physics_advance_count - before.physics_advance_count,
      tickP95Ms: metrics.tick_p95_ms, status: job.status, ops };
    console.log("route", id, sample, position.x - x, position.y - y);
    return { sample, position };
  }

  command("clear @a");
  command(`setblock ${at(0, -1)} stone`);
  command(`setblock ${at(3, -1)} stone`);
  command(`setblock ${at(1, -1)} stone`);
  command(start);
  command("item replace entity @a weapon.mainhand with cobblestone 1");
  command("item replace entity @a inventory.0 with dirt 1");
  await ready(async () => await count("cobblestone") === 1 && await count("dirt") === 1);
  const place = { id: "target", type: "place_block", item_id: "minecraft:cobblestone", pos: p(3), face: "up" };
  const reserved = await run("reserved", [{ ...walk(2), allow_place: true }, place], 0, 2);
  check(reserved.sample.status === "completed" && same(reserved.position, p(2)) &&
    await block("dirt", p(2, -1)) && await block("cobblestone", p(3)) &&
    await count("cobblestone") === 0 && await count("dirt") === 0 &&
    reserved.sample.ops.join() === "path_scaffold,place_block",
    "move reserves the next step's block and borrows the spare material", reserved.sample);

  return (await status()).position;
}
