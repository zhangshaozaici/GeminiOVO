#!/usr/bin/env node
// One run owns one disposable server, home, writer and lifecycle. No user endpoint fallback.
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const root = fileURLToPath(new URL("../forge/", import.meta.url));
const props = await readFile(path.join(root, "gradle.properties"), "utf8");
const version = key => props.match(new RegExp("^" + key + "=(.+)$", "m"))[1].trim();
const mode = process.argv[2] ?? "all";
if (!["all", "doctor", "observe", "plan", "placement", "batch", "series", "stop"].includes(mode)) throw Error("Unknown feature");
if (process.env.GEMINI_OVO_ACCEPT_EULA !== "true") throw Error("Minecraft EULA consent required for this disposable Forge server.");
const dir = await mkdtemp(path.join(tmpdir(), "geminiovo-verify-"));
const home = path.join(dir, "home");
const evidence = path.join(root, "build", "verification", path.basename(dir) + ".json");
const proof = { feature: mode, forge: version("forge_version"), mod: version("mod_version"), checks: [] };
let child, ended, exit, closed = false, lastError = "", endpoint, session, seq = 0;
const endpointFile = path.join(home, "runtime-endpoint.json");
function check(value, label, data = {}) {
  if (!value) throw Error(label);
  proof.checks.push({ label, ...data });
  console.log("PASS", label);
}
async function rpc(method, params = {}) {
  const reply = await fetch(endpoint.url, {
    method: "POST", signal: AbortSignal.timeout(25000),
    headers: { Authorization: "Bearer " + endpoint.token, "Content-Type": "application/json",
      Accept: "application/json, text/event-stream", ...(session && { "MCP-Session-Id": session }) },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method, params }),
  });
  if (!reply.ok) throw Error("MCP " + method + " HTTP " + reply.status);
  if (method === "initialize") session = reply.headers.get("mcp-session-id");
  const { result, error } = await reply.json();
  if (error || !result) throw Error("MCP " + method + " failed");
  return result;
}
async function call(name, args = {}) {
  const result = await rpc("tools/call", { name, arguments: args });
  if (args.compact && result.structuredContent) throw Error("compact reply duplicated its JSON");
  const body = result.structuredContent ?? JSON.parse(result.content[0].text);
  if (!body.ok) throw Error(name + " rejected " + String(body.error_code).replace(/[^A-Z_]/g, ""));
  return body;
}
async function seed() {
  await mkdir(home);
  await writeFile(path.join(dir, "eula.txt"), "eula=true\n");
  await writeFile(path.join(dir, "server.properties"),
    "server-ip=127.0.0.1\nserver-port=0\nlevel-type=minecraft\\:flat\nlevel-seed=1234\ndifficulty=peaceful\nspawn-protection=0\nview-distance=3\nsimulation-distance=3\nenable-rcon=false\n");
  await writeFile(path.join(home, "binding.json"), JSON.stringify({ owner_uuid: randomUUID(), owner_name: "TestHost" }));
}

async function launch() {
  endpoint = session = undefined;
  closed = false;
  exit = undefined;
  lastError = "";
  const win = process.platform === "win32";
  const flags = ["--console=plain", "--no-daemon", "-x", "downloadAssets", ...(process.argv.includes("--offline") ? ["--offline"] : []), "runServer"];
  child = spawn(win ? "cmd.exe" : "./gradlew", win ? ["/d", "/c", "gradlew.bat", ...flags] : flags, {
    cwd: root, windowsHide: true, detached: !win, env: { ...process.env, GEMINI_OVO_VERIFY_DIR: dir, GEMINI_OVO_FORGE_HOME: home },
  });
  child.stdin.on("error", () => {});
  ended = new Promise(resolve => {
    child.on("error", () => { lastError = "Gradle launch failed"; });
    child.on("close", code => { closed = true; exit = code; resolve(); });
  });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => {
    for (const line of chunk.toString().split(/\r?\n/)) {
      const cause = line.match(/(?:Caused by: |Exception in thread "\w+" )?([\w.]+(?:Exception|Error))\b/);
      if (cause) lastError = cause[1] + (line.match(/(?:NoClassDefFoundError|ClassNotFoundException): ([\w./]+)/)?.[1] ?? "");
      if (/^> Task :[\w]+ FAILED/.test(line)) lastError = line.trim();
    }
  });
  const deadline = Date.now() + 240000;
  while (Date.now() < deadline && !closed) {
    try { endpoint = JSON.parse(await readFile(endpointFile, "utf8")); break; }
    catch (err) { if (err.code !== "ENOENT") throw err; }
    await sleep(250);
  }
  if (!endpoint) throw Error("Forge did not start " + (exit ?? "timeout") + " " + lastError);
}
async function doctor(restarted = false) {
  check(!closed && endpoint.url === "http://127.0.0.1:" + endpoint.port + "/mcp" &&
    endpoint.forge_version === proof.forge && endpoint.mod_version === proof.mod, "isolated Forge endpoint and build");
  await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "verify-geminiovo", version: "1" } });
  const tools = (await rpc("tools/list")).tools.map(t => t.name);
  let status = await call("companion_status");
  for (let i = 0; !status.world_ready && i < 50; i++) {
    await sleep(100);
    status = await call("companion_status");
  }
  check(session && status.world_ready && status.instance_id === endpoint.instance_id &&
    status.owner_bound && !status.stopped && !status.active_job_id && (restarted || !status.companion_present) &&
    ["observe", "plan_submit", "get_events", "stop"].every(t => tools.includes(t)), restarted ? "restart has no active task or stop lock" : "authenticated clean world and tools");
}
async function drive() {
  await call("companion_join");
  const status = await call("companion_status");
  check(status.companion_present && status.alive && status.position, "join visible in companion_status");
  let origin = status.position;
  if (mode === "all" || mode === "series") {
    // A different user action exercises the same position syntax without mining or placing privileges.
    const width = 10;
    const first = { x: origin.x + 1, y: origin.y, z: origin.z };
    const end = { x: first.x + width - 1, y: first.y, z: first.z + width - 1 };
    const total = width * width;
    child.stdin.write("fill " + [first.x, first.y, first.z, end.x, end.y, end.z].join(" ") +
      " minecraft:lever[face=floor,facing=north,powered=false]\n");
    const scan = async () => (await call("observe", { scope: "blocks", detail: "full", compact: true,
      block_pos: { ...first, x: first.x + 5, z: first.z + 5 }, radius: 6, vertical_radius: 1,
      item_filter: "minecraft:lever", limit: 128 })).blocks;
    let initial = await scan();
    for (let i = 0; i < 40 && initial.blocks.length !== total; i++) { await sleep(100); initial = await scan(); }
    check(!initial.truncated && initial.blocks.length === total && initial.blocks.every(b => b.properties?.powered === "false"),
      "all targets start off", { targets: total });
    const steps = Array.from({ length: width }, (_, row) => ({
      id: "row" + row,
      for_each_pos: { start: { x: row % 2 ? end.x : first.x, y: first.y, z: first.z + row },
        stride: { x: row % 2 ? -1 : 1, y: 0, z: 0 }, count: width },
      body_steps: [{ type: "use_block" }],
    }));
    const explicit = steps.flatMap(({ id, for_each_pos: { start, stride, count } }) =>
      Array.from({ length: count }, (_, i) => ({ id: id + "_" + (i + 1) + "_1", type: "use_block",
        pos: { x: start.x + stride.x * i, y: start.y, z: start.z } })));
    const startTime = performance.now();
    const result = await call("plan_submit", { request_id: "series", steps, wait_s: 15, compact: true,
      budget: { max_steps: total, max_ticks: 2400, break_budget: 0, place_budget: 0 } });
    let cursor = result.cursor;
    let job = result.brief_state.job;
    let polls = 0;
    while (["running", "queued", "waiting"].includes(job.status) && polls < 9) {
      const poll = await call("get_events", { after: cursor, wait_s: 15, job_id: result.job_id,
        wait_mode: "attention", summary: true, compact: true, brief_state: true });
      if (poll.resync_required || poll.long_poll_busy) throw Error("series cursor unavailable");
      cursor = poll.cursor;
      job = poll.brief_state.job;
      polls++;
      console.log("Progress", job.completed_steps, job.status);
    }
    const elapsedMs = Math.round(performance.now() - startTime);
    const final = await scan();
    const on = final.blocks.filter(b => b.properties?.powered === "true").length;
    const keys = list => list.map(b => [b.pos.x, b.pos.y, b.pos.z].join(",")).sort().join("|");
    console.log("Series outcome", job.status, job.completed_steps, "observed on", on, "ms", elapsedMs);
    if (job.status !== "completed") console.log("Blocker", (job.detail ?? "").replace(/[^A-Za-z _]/g, "").slice(0,90));
    check(job.status === "completed" && job.completed_steps === total && on === total && !final.truncated &&
      keys(initial.blocks) === keys(final.blocks), "all targets changed with one submission",
      { submitted: 1, completed: job.completed_steps, observedOn: on, polls, elapsedMs,
        stepBytes: Buffer.byteLength(JSON.stringify(steps)), explicitStepBytes: Buffer.byteLength(JSON.stringify(explicit)) });
    if (mode === "all") {
      child.stdin.write("fill " + [first.x, first.y, first.z, end.x, end.y, end.z].join(" ") + " minecraft:air\n");
      for (let i = 0; i < 40 && (await scan()).blocks.length; i++) await sleep(100);
      check((await scan()).blocks.length === 0, "removed series fixtures before next journey");
      origin = (await call("companion_status")).position;
    }
  }
  if (mode === "all" || mode === "observe") {
    const request = { scope: "blocks", block_pos: origin, radius: 8, vertical_radius: 2, limit: 128,
      item_filter: "minecraft:grass_block", compact: true };
    const base = await call("observe", { ...request, want_delta: true });
    const next = await call("observe", { ...request, base_id: base.snapshot_id });
    check(base.mode === "full" && base.blocks.blocks.length === 128 && next.mode === "unchanged" && next.base_id === base.snapshot_id,
      "observe blocks then unchanged", { fullBytes: Buffer.byteLength(JSON.stringify(base)), unchangedBytes: Buffer.byteLength(JSON.stringify(next)) });
  }
  if (mode === "all" || mode === "observe") {
    const slab = { x: origin.x - 3, y: origin.y, z: origin.z };
    const chest = { ...slab, z: slab.z + 2 };
    child.stdin.write("setblock " + [slab.x, slab.y, slab.z].join(" ") + " minecraft:oak_slab[type=bottom]\n");
    child.stdin.write("setblock " + [chest.x, chest.y, chest.z].join(" ") + " minecraft:chest\n");
    child.stdin.write("give @a minecraft:water_bucket 1\n");
    let bucket;
    for (let i = 0; i < 40 && !bucket; i++) {
      await sleep(100);
      bucket = (await call("observe", { scope: "inventory", item_filter: "minecraft:water_bucket" })).inventory[0];
    }
    const tank = bucket?.fluids?.tanks?.[0];
    check(tank?.fluid_id === "minecraft:water" && tank.amount_mb === 1000, "inventory exposes water and amount", { amountMb: tank?.amount_mb });
    const scan = await call("observe", { scope: "blocks", block_pos: slab, radius: 1, item_filter: "minecraft:oak_slab", detail: "full" });
    const state = scan.blocks.blocks[0]?.properties;
    check(state?.type === "bottom" && state.waterlogged === "false", "block details distinguish bottom dry slab");
    const pair = await call("observe", { scope: "container", block_positions: [chest, slab] });
    check(pair.containers.length === 2 && pair.containers[0].block_id === "minecraft:chest" &&
      pair.containers[0].state === "loaded" && pair.containers[1].state === "not_container", "container order and empty versus unavailable");
  }
  if (mode === "all" || mode === "plan") {
    const dest = { ...origin, x: origin.x + 3 };
    const result = await call("plan_submit", { request_id: "walk", goal: "walk then turn", wait_s: 12,
      budget: { max_ticks: 200, max_steps: 2, break_budget: 0, place_budget: 0 },
      steps: [{ id: "go", type: "move_to", pos: dest, range: 0.6 }, { id: "turn", type: "look_at", pos: origin }] });
    const query = await call("plan_query", { request_id: "walk", detail: "summary" });
    const now = await call("companion_status");
    check(result.status === "completed" && query.status === "completed" && query.completed_steps === 2 &&
      now.position.x === dest.x && now.position.z === dest.z, "one plan moves and turns", { completed: query.completed_steps, displacementX: now.position.x - origin.x });
  }
  if (mode === "all" || mode === "placement") {
    const start = (await call("companion_status")).position;
    const occupied = { ...start, x: start.x + 7, y: start.y - 1 };
    const observation = { scope: "blocks", block_pos: occupied, item_filter: "minecraft:grass_block", radius: 1, vertical_radius: 1 };
    const ground = async () => (await call("observe", observation)).blocks.blocks.some(b =>
      b.pos.x === occupied.x && b.pos.y === occupied.y && b.pos.z === occupied.z);
    check(await ground(), "solid ground fixture present");
    await call("plan_submit", { request_id: "occupied", wait_s: 6, goal: "reject occupied target",
      budget: { max_ticks: 80, max_steps: 1, break_budget: 0, place_budget: 1 },
      steps: [{ id: "bad", type: "place_block", pos: occupied, auto_approach: true }] });
    const query = await call("plan_query", { request_id: "occupied", detail: "summary" });
    const now = await call("companion_status");
    console.log("Placement status", query.status, "displacement", now.position.x - start.x);
    check(query.status === "failed" && /occupied/.test(query.detail) && now.position.x === start.x &&
      now.position.z === start.z && await ground(), "occupied placement fails before movement and preserves block");
  }
  if (mode === "all" || mode === "batch") {
    const start = (await call("companion_status")).position;
    const first = { ...start, x: start.x + 2 };
    const stride = { x: 0, y: 0, z: 1 };
    const count = 3;
    const scan = async id => (await call("observe", { scope: "blocks", block_pos: first, radius: 3,
      vertical_radius: 1, item_filter: id, limit: 48 })).blocks.blocks.filter(b =>
      b.pos.x === first.x && b.pos.y === first.y && b.pos.z >= first.z && b.pos.z < first.z + count).length;
    // Only seed the disposable server. All actions under test go through the mod's normal controller.
    child.stdin.write("give @a minecraft:cobblestone 3\n");
    child.stdin.write("fill " + [first.x, first.y, first.z, first.x, first.y, first.z + 2].join(" ") + " minecraft:dirt\n");
    for (let i = 0; i < 40 && (await scan("minecraft:dirt")) !== count; i++) await sleep(100);
    check((await scan("minecraft:dirt")) === count, "three replaceable work targets seeded");
    const inventory = async () => (await call("observe", { scope: "inventory", item_filter: "minecraft:cobblestone" }))
      .inventory.reduce((n, item) => n + item.count, 0);
    check(await inventory() === 3, "three blocks in companion inventory");
    const args = { request_id: "batch", goal: "replace three blocks", wait_s: 18, compact: true,
      budget: { max_ticks: 320, max_steps: 6, break_budget: 3, place_budget: 3 },
      steps: [{ id: "row", for_each_pos: { start: first, stride, count }, body_steps: [
        { type: "break_block" }, { type: "place_block", item_id: "minecraft:cobblestone", auto_equip: true }
      ] }] };
    const before = (await call("companion_status", { include_metrics: true })).metrics.lookahead;
    const result = await call("plan_submit", args);
    const query = await call("plan_query", { request_id: args.request_id, detail: "summary" });
    console.log("Batch status", query.status, query.completed_steps, query.pause_reason ?? "");
    if (query.status !== "completed") console.log("Blocker", (query.detail ?? "").replace(/[^A-Za-z _]/g, "").slice(0,90));
    check(!("inventory_counts" in result.brief_state) && result.brief_state.job.job_id === query.job_id, "compact receipt belongs to the submitted job");
    check(query.status === "completed" && query.completed_steps === 6 && result.status === query.status &&
      (await scan("minecraft:cobblestone")) === count && await inventory() === 0,
      "one submission replaces three cells and consumes three blocks", { completed: query.completed_steps, requestBytes: Buffer.byteLength(JSON.stringify(args)),
        responseBytes: Buffer.byteLength(JSON.stringify(result)) });
    const after = (await call("companion_status", { include_metrics: true })).metrics.lookahead;
    check(after.wasted_path_expansions === before.wasted_path_expansions,
      "no discarded speculative routes during replacement", { attempts: after.attempts - before.attempts,
        hits: after.hits - before.hits, invalidations: after.invalidations - before.invalidations });
    const duplicate = await call("plan_submit", { ...args, wait_s: 0 });
    check(duplicate.deduplicated && duplicate.job_id === result.job_id && await scan("minecraft:cobblestone") === count,
      "same request returns original job without replay");
  }
  if (mode === "all" || mode === "stop") {
    const plan = await call("plan_submit", { request_id: "wait", steps: [{ id: "pause", type: "wait", ticks: 200 }] });
    await call("stop");
    const state = await call("companion_status");
    const query = await call("plan_query", { job_id: plan.job_id, detail: "summary" });
    check(!state.stopped && !state.active_job_id && query.status === "stopped", "stop cancels work without locking");
    const nextPlan = async id => call("plan_submit", { request_id: id, wait_s: 5,
      steps: [{ id: "fresh", type: "look_at", pos: origin }] });
    const fresh = await nextPlan("next");
    check(fresh.status === "completed" && (await call("plan_query", { job_id: plan.job_id, detail: "summary" })).status === "stopped",
      "new request completes immediately and old task stays stopped");
    await call("stop");
    const instance = endpoint.instance_id;
    const world = endpoint.world_id;
    await shutdown();
    await rm(endpointFile, { force: true });
    await launch();
    await doctor(true);
    check(instance !== endpoint.instance_id && world === endpoint.world_id, "same saved world in a new server process");
    await call("companion_join");
    check((await nextPlan("after-restart")).status === "completed", "fresh work runs after restart without resume");
  }
}
async function shutdown() {
  let forced = false;
  if (child && !closed) {
    child.stdin.write("stop\n");
    await Promise.race([ended, sleep(40000, undefined, { ref: false })]);
    if (!closed && child.pid) {
      forced = true;
      // This run exclusively owns the single-use Gradle process tree.
      if (process.platform === "win32") {
        spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      } else {
        process.kill(-child.pid, "SIGKILL");
      }
      await Promise.race([ended, sleep(10000, undefined, { ref: false })]);
    }
    if (!closed) throw Error("Forge shutdown not confirmed");
  }
  if (endpoint) {
    const alive = await fetch(endpoint.url, { signal: AbortSignal.timeout(1000) }).then(() => true, () => false);
    check(!alive && exit === 0 && !forced, "server stopped and MCP port released");
  }
}
async function cleanup() {
  try {
    await shutdown();
  } finally {
    if (path.dirname(dir) !== tmpdir() || !path.basename(dir).startsWith("geminiovo-verify-")) throw Error("Unexpected scratch directory");
    if (closed || !child) await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  }
}
try {
  await seed();
  await launch();
  await doctor();
  if (mode !== "doctor") await drive();
  proof.passed = true;
} catch (error) {
  proof.passed = false;
  throw error;
} finally {
  try {
    await cleanup();
  } catch (error) {
    proof.passed = false;
    throw error;
  } finally {
    await mkdir(path.dirname(evidence), { recursive: true });
    await writeFile(evidence, JSON.stringify(proof, null, 2) + "\n");
    console.log(path.relative(root, evidence));
  }
}
check(JSON.parse(await readFile(evidence, "utf8")).passed === true, "proof survives cleanup");
