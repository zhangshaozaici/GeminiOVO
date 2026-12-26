import assert from "node:assert/strict";

export async function verifySpace({ call, check, consoleCmd, sleep, probe }) {
  const key = pos => [pos.x, pos.y, pos.z].join(" ");
  const observe = async (layout, changes = {}) => {
    const response = await call("observe", {
      scope: "space", space_for: "stand", for_each_pos: layout, compact: true, ...changes,
    });
    check(Number.isInteger(response.observed_at_tick) && Array.isArray(response.space?.points),
      "space reads return current per-point facts");
    return response.space;
  };
  const start = (await call("companion_status")).position;
  const origin = { ...start, x: start.x + 2, z: start.z - 3 };
  const layout = { origin, size: [8, 1, 8] };
  const floor = { ...origin, y: start.y - 1 };
  consoleCmd("fill " + key(floor) + " " + key({ ...floor, x: floor.x + 7, z: floor.z + 7 }) + " stone");
  consoleCmd("fill " + key(origin) + " " + key({ ...origin, x: origin.x + 7, y: start.y + 2, z: origin.z + 7 }) + " air");
  consoleCmd("fill " + key(origin) + " " + key({ ...origin, x: origin.x + 1 }) + " stone");
  await probe();
  const first = await observe(layout, { limit: 1 });
  assert.deepEqual(first.points.map(p => [key(p.pos), p.usable]), [
    [key(origin), false], [key({ ...origin, x: origin.x + 1 }), false], [key({ ...origin, x: origin.x + 2 }), true]
  ]);
  check(first.truncated && first.total === 64 && first.next_offset === 3,
    "one usable point ends the search without claiming the remaining 61 were checked");

  const row = Array.from({ length: 8 }, (_, i) => ({ ...origin, x: origin.x + i, z: origin.z + 3 }));
  const set = (pos, block, dy = 0) => consoleCmd("setblock " + key({ ...pos, y: pos.y + dy }) + " " + block);
  set(row[0], "air", -1);
  set(row[1], "stone");
  set(row[2], "stone", 1);
  set(row[3], "oak_slab[type=bottom,waterlogged=true]", -1);
  set(row[4], "magma_block", -1);
  set(row[5], "oak_slab[type=bottom]", -1);
  consoleCmd("summon pig " + [row[6].x + 0.5, row[6].y, row[6].z + 0.5].join(" ") + " {NoAI:1b,Tags:[space109]}");
  await probe();
  const standing = await observe(row);
  assert.deepEqual(standing.points.map(p => p.state), ["no_support", "collision", "clearance", "liquid",
    "hazard", "usable", "entity", "usable"]);
  assert.deepEqual(standing.points.filter(p => p.usable).map(p => p.floor_y), [origin.y - 0.5, origin.y]);
  const slab = { ...row[5], y: origin.y - 1 };
  const surface = (await observe([slab])).points[0];
  const occupied = (await observe([slab], { space_for: "place" })).points[0];
  check(surface.usable && surface.floor_y === origin.y - 0.5 && !occupied.usable && occupied.state === "collision",
    "a partial floor and its air cell indicate one standing height without redirecting placement");
  const placing = await observe(row, { space_for: "place" });
  check(!placing.truncated && placing.points.length === 8 && placing.points[2].usable && !placing.points[6].usable &&
    placing.points[5].floor_y === origin.y - 0.5, "a clear place cell needs no headroom, an occupied cell cannot be placed into");
  consoleCmd("kill @e[tag=space109]");

  const protection = (name, min) => call("protection", min
    ? { action: "set_zone", name, min, max: min } : { action: "remove_zone", name });
  const a = row[7], b = { ...a, z: a.z + 1 }, c = { ...a, z: a.z + 2 };
  const support = { ...b, y: b.y - 1 };
  await protection("space", support);
  await call("protection", { action: "set_private_chest", pos: a });
  const hidden = await observe([a, b, c, { ...a, y: -65 }]);
  assert.deepEqual(hidden.points.map(p => p.state), ["unreadable", "protected", "usable", "out_of_bounds"]);
  check(hidden.points.every(p => p.usable === (p.state === "usable") && (p.usable || !("floor_y" in p))),
    "hidden targets and protected supports give no ground detail or placement permission");
  await protection("space");
  await call("protection", { action: "remove_private_chest", pos: a });

  const shape = { origin: a, layers: [["#", ".", "#"]] };
  const looked = await call("plan_submit", { request_id: "space-mask", wait_s: 8, compact: true,
    steps: [{ id: "look", for_each_pos: shape, body_steps: [{ type: "look_at" }] }],
    budget: { max_steps: 2, max_ticks: 120, break_budget: 0, place_budget: 0 } });
  const ref = looked.brief_state?.job?.position_sets?.look?.ref;
  check(looked.status === "completed" && ref, "a settled look batch supplies a position reference");
  const translated = { ref, select: "targets", offset: [-1, 0, 0] };
  const fromRef = await observe(translated);
  const explicit = await observe({ origin: { ...a, x: a.x - 1 }, layers: shape.layers });
  assert.deepEqual(fromRef.points, explicit.points);
  const revoked = async layout => call("observe", { scope: "space", space_for: "stand", for_each_pos: layout });
  await protection("space", c);
  await assert.rejects(revoked(translated), /POSITION_REF_FORBIDDEN/);
  await protection("space");
  await assert.rejects(revoked({ ...translated, ref: "expired" }), /POSITION_REF_EXPIRED/);
  check(true, "mask, reference and offset agree and an inaccessible or stale source cannot be reused");

  await compareSpace({ call, check, consoleCmd, sleep });
  consoleCmd("tp @a 0.5 -60 0.5");
  consoleCmd("fill -5 -61 -2 5 -61 4 stone");
  consoleCmd("fill -5 -60 -2 5 -57 4 air");
  consoleCmd("clear @a");
  consoleCmd("give @a bricks 2");
  const target = { x: 1, y: -60, z: 2 };
  const step = pos => ({ id: "place", type: "place_block", item_id: "minecraft:bricks",
    pos, face: "up", require_space: true, auto_equip: true });
  const submit = (name, steps) => call("plan_submit", { request_id: "space-" + name, steps,
    budget: { max_steps: steps.length, max_ticks: 100, break_budget: 0, place_budget: 1 } });
  async function settled(job) {
    for (let i = 0; i < 140; ++i) {
      const data = await call("plan_query", { job_id: job.job_id });
      if (!["queued", "running", "waiting"].includes(data.status)) return data;
      await sleep(50);
    }
    throw Error("Space check did not settle");
  }
  for (const [change, expected, disturb] of [
    ["hazard", "air", () => set(target, "magma_block", -1)],
    ["occupied", "stone", () => set(target, "stone")],
    ["no-support", "air", () => set(target, "air", -1)],
    ["protected", "air", () => protection("space", { ...target, y: target.y - 1 })]
  ]) {
    set(target, "stone", -1);
    set(target, "air");
    const stock = await probe();
    const selected = (await observe([target], { space_for: "place" })).points[0];
    check(selected.usable && stock.bricks === 2 && stock.tile1 === "Block{minecraft:air}", "initial candidate " + change);
    await probe("track");
    const job = await submit(change, [{ id: "gap", type: "wait", ticks: 20 }, step(selected.pos)]);
    await disturb();
    const final = await settled(job);
    const motion = await probe("motion");
    const actual = await probe();
    check((change === "protected" ? final.status === "blocked" && final.pause_reason === "protection_denied" :
      final.status === "failed") && final.remaining_place_budget === 1 &&
      !motion.moved && actual.bricks === 2 && actual.tile1 === "Block{minecraft:" + expected + "}" &&
      !final.receipt.operations.some(op => op.kind === "place_block"),
      "no movement or write after " + change);
    if (change === "protected") {
      await call("stop");
      await protection("space");
    }
  }
  // Explicit support is part of an ordinary face request, even without the dry-space predicate.
  const ordinary = { ...step({ ...target, x: 2 }) };
  delete ordinary.require_space;
  consoleCmd("tp @a -4.5 -60 0.5");
  set(ordinary.pos, "stone", -1);
  await sleep(200);
  check((await observe([ordinary.pos], { space_for: "place" })).points[0].usable, "ordinary face initially supported");
  set(ordinary.pos, "air", -1);
  await probe("track");
  const unsupported = await settled(await submit("ordinary-removed", [ordinary]));
  const motion = await probe("motion");
  const untouched = await probe();
  check(unsupported.status === "failed" && unsupported.remaining_place_budget === 1 && !motion.moved &&
    untouched.bricks === 2 && untouched.tile2 === "Block{minecraft:air}" &&
    !unsupported.receipt.operations.some(op => op.kind === "place_block"),
    "lost explicit support stops an ordinary placement before any approach");
  consoleCmd("tp @a 0.5 -60 0.5");
  set(ordinary.pos, "dirt", -1);
  set(ordinary.pos, "grass");
  consoleCmd("give @a bricks 1");
  check((await probe()).tile2 === "Block{minecraft:grass}", "ordinary target is a replaceable plant");
  const replaced = await settled(await submit("replace", [ordinary]));
  const replacement = await probe();
  check(replaced.status === "completed" && replacement.bricks === 2 && replacement.tile2 === "Block{minecraft:bricks}",
    "ordinary placement still replaces a plant using the native item");
  set(target, "stone", -1);
  const done = await settled(await submit("valid", [step(target)]));
  const actual = await probe();
  check(done.status === "completed" && done.remaining_place_budget === 0 &&
    done.receipt.operations.filter(op => op.kind === "place_block" && op.effects === "confirmed").length === 1 &&
    actual.bricks === 1 && actual.tile1 === "Block{minecraft:bricks}", "valid floor commits one native placement");

  consoleCmd("tp @a 896.5 -60 0.5");
  const remote = { x: 1008, y: -60, z: 0 };
  const remoteRequest = { scope: "space", space_for: "place", for_each_pos: [remote], want_delta: true };
  async function remoteState(loaded) {
    for (let i = 0; i < 150; i++) {
      const read = await call("observe", remoteRequest);
      const point = read.space.points[0];
      if ((point.state !== "unloaded") === loaded) return read;
      await sleep(150);
    }
    throw Error("Remote chunk did not change load state");
  }
  consoleCmd("forceload add 1008 0");
  for (let i = 0; i < 100 && (await call("companion_status")).position.x !== 896; i++) await sleep(100);
  check((await call("companion_status")).position.x === 896, "remote test starts inside the search range");
  await remoteState(true);
  set(remote, "stone", -1);
  set(remote, "air");
  await probe();
  const saved = await remoteState(true);
  check(saved.space.points[0].usable, "forced chunk starts with a usable place cell");
  consoleCmd("forceload remove 1008 0");
  const stale = await remoteState(false);
  const update = await call("observe", { ...remoteRequest, base_id: saved.snapshot_id });
  const point = (update.space ?? update.patch?.space)?.points?.[0];
  check(update.mode !== "unchanged" && point?.state === "unloaded" && !point.usable &&
    stale.observed_at_tick > saved.observed_at_tick, "a previous baseline cannot turn an unloaded target into air");
  await probe("track");
  const refused = await settled(await submit("unloaded", [step(remote)]));
  const still = await probe("motion");
  check(refused.status === "failed" && !still.moved && refused.remaining_place_budget === 1 &&
    !refused.receipt.operations.some(op => op.kind === "place_block") &&
    (await call("observe", remoteRequest)).space.points[0].state === "unloaded",
    "the stale candidate triggers no movement, chunk load or click");
  consoleCmd("forceload add 1008 0");
  await remoteState(true);
  check((await probe("remote")).tile === "Block{minecraft:air}" && (await probe()).bricks === 1,
    "reloaded target and inventory agree with the rejected operation");
  consoleCmd("forceload remove 1008 0");
}

// The only difference inside a trial is how far the identical ordered checks are expanded.
// Timing deltas are diagnostic, never a wall-clock pass threshold.
export async function compareSpace({ call, check, consoleCmd, sleep }) {
  const start = (await call("companion_status")).position;
  const { x, z } = start, y = start.y + 18;
  const origin = { x: x + 2, y, z };
  const points = Array.from({ length: 36 }, (_, i) => ({ x: origin.x + i % 6, y, z: z + Math.floor(i / 6) }));
  const box = { origin, size: [6, 1, 6] };
  const fill = (a, b, block) => consoleCmd("fill " + [...a, ...b, block].join(" "));
  const status = () => call("companion_status", { include_metrics: true });
  const timing = async () => (await status()).metrics.timing.observe ?? { count: 0, total_ms: 0 };
  const read = async (for_each_pos, options = {}) => (await call("observe", {
    scope: "space", space_for: "stand", for_each_pos, compact: true, ...options,
  })).space;
  async function tp(pos) {
    consoleCmd("tp @a " + [pos.x + 0.5, pos.y, pos.z + 0.5].join(" "));
    for (let i = 0; i < 80; i++) {
      await sleep(50);
      const at = (await status()).position;
      if (at.x === pos.x && at.y === pos.y && at.z === pos.z) return;
    }
    throw Error("Space comparison start not reached");
  }
  async function measure(variant) {
    const before = await timing();
    const rows = [];
    if (variant === "single") {
      for (const pos of points) {
        const one = await read([pos]);
        assert.equal(one.points.length, 1);
        assert.equal(one.truncated, false);
        rows.push(one.points[0]);
      }
    } else if (variant === "pages") {
      for (const offset of [0, 32]) {
        const page = await read(box, { offset });
        assert.equal(page.total, 36);
        assert.equal(page.offset, offset);
        assert.equal(page.truncated, offset === 0);
        assert.equal(page.next_offset, offset === 0 ? 32 : undefined);
        rows.push(...page.points);
      }
    } else {
      const first = await read(box, { limit: 1 });
      assert.equal(first.truncated, true);
      assert.equal(first.next_offset, 3);
      rows.push(...first.points);
    }
    const after = await timing();
    const calls = after.count - before.count;
    assert.equal(calls, { single: 36, pages: 2, first: 1 }[variant]);
    return { rows, metrics: { calls, checked: rows.length, mainThreadMs: +(after.total_ms - before.total_ms).toFixed(3) } };
  }

  fill([x, y - 1, z], [x + 9, y - 1, z + 5], "stone");
  fill([x, y, z], [x + 9, y + 2, z + 5], "air");
  fill([x + 2, y, z], [x + 3, y, z], "stone");
  for (const [side, ground] of [["left", "stone"], ["right", "slab"], ["left", "slab"], ["right", "stone"]]) {
    const initial = { x: side === "left" ? x : x + 9, y, z };
    const half = ground === "slab";
    fill([x + 2, y - 1, z], [x + 7, y - 1, z + 5], half ? "oak_slab[type=bottom]" : "stone");
    await tp(initial);
    assert.deepEqual((await status()).position, initial);
    // Warm each request form before sampling, reverse evaluation order when the start changes.
    await read([points[0]]);
    await read(box);
    await read(box, { limit: 1 });
    const samples = {};
    const order = side === "left" ? ["single", "pages", "first"] : ["first", "pages", "single"];
    for (const variant of order) samples[variant] = await measure(variant);
    const { single, pages, first } = samples;
    assert.deepEqual(single.rows.map(p => p.pos), points);
    assert.deepEqual(pages.rows, single.rows);
    assert.deepEqual(first.rows, single.rows.slice(0, 3));
    const selected = single.rows.find(p => p.usable);
    assert.deepEqual(selected.pos, points[2]);
    assert.equal(selected.floor_y, y - (half ? 0.5 : 0));
    assert.deepEqual(first.rows.at(-1), selected);
    assert.deepEqual((await status()).position, initial);
    check(true, "same first floor and complete ordered pages " + side + "/" + ground,
      { single: single.metrics, pages: pages.metrics, first: first.metrics });
  }
  await tp(start);
  fill([x, y - 1, z], [x + 9, y + 2, z + 5], "air");
}
