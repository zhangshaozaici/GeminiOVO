import assert from "node:assert/strict";

// A newly dropped stack is near enough for the idle sweep. The controller can
// inspect its offer before choosing, even if the item settles during that read.
export async function verifyIdlePickup({ call, check, consoleCmd, probe }) {
  const item = "minecraft:bricks";
  const after = (await call("get_events")).cursor;
  consoleCmd("clear @a");
  consoleCmd("tp @a 0.5 -60 0.5");
  assert.equal((await probe()).bricks, 0);
  consoleCmd('summon item 2.5 -59.9 0.5 {Item:{id:"minecraft:bricks",Count:1b},PickupDelay:20s,Motion:[0.0d,0.0d,0.0d]}');
  await probe();
  const offer = await call("get_events", { after, wait_mode: "initiative", wait_s: 4, watch_items: [item] });
  const scene = offer.events.findLast(e => e.type === "idle_scene");
  assert.equal(scene?.drops?.[item], 1);
  assert.equal(offer.brief_state.inventory_counts[item], 0);
  // Each independent witness read crosses a server tick.
  await probe("track");
  for (let i = 0; i < 7; i++) assert.equal((await probe()).bricks, 0);
  const movement = await probe("motion");
  const result = await call("plan_submit", { request_id: "idle-pickup", scene_id: scene.scene_id,
    after: offer.cursor, wait_s: 6, watch_items: [item],
    budget: { break_budget: 0, place_budget: 0, max_steps: 8, max_ticks: 100 },
    objective: { inventory: { [item]: 1 }, pickup_radius: 8 } });
  check(!movement.moved && result.status === "completed" && result.brief_state.inventory_counts[item] === 1 &&
    (await probe()).bricks === 1, "a nearby idle sweep leaves the new scene usable for a zero-edit pickup");
}
