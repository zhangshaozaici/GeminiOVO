#!/usr/bin/env node
// One run owns one disposable server, home, writer and lifecycle. No user endpoint fallback.
import { loopbackPort, startWitness } from "./observer/witness.mjs";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const root = fileURLToPath(new URL("../forge/", import.meta.url));
const props = await readFile(path.join(root, "gradle.properties"), "utf8");
const version = key => props.match(new RegExp("^" + key + "=(.+)$", "m"))[1].trim();
const mode = process.argv[2] ?? "all";
if (!["all", "doctor", "session", "cursor", "observe", "plan", "footing", "placement", "precision", "observer", "batch", "series", "stop", "profile", "objective", "continuity", "initiative", "memory", "goals", "positions", "scaffold", "dynamic", "refs", "mixed", "routecost", "feedback", "reroute", "journey", "quests", "owner", "teams", "held", "tap", "slots", "wrappers", "remote", "controls", "supply", "space", "direct", "diagnostics"].includes(mode)) throw Error("Unknown feature");
if (["owner", "held", "tap", "slots", "wrappers", "remote", "controls", "supply", "space", "direct", "diagnostics"].includes(mode) && !process.env.GEMINI_OVO_VERIFY_SERVER)
  throw Error("Set GEMINI_OVO_VERIFY_SERVER to an installed Forge server.");
if (["quests", "teams"].includes(mode) && !process.env.GEMINI_OVO_QUEST_SERVER)
  throw Error("Set GEMINI_OVO_QUEST_SERVER to an installed Forge server with the test dependencies.");
if (process.env.GEMINI_OVO_ACCEPT_EULA !== "true") throw Error("Minecraft EULA consent required for this disposable Forge server.");
if (mode === "observer" && !process.argv.includes("--open-game-window"))
  throw Error("Observer opens Minecraft and may capture the mouse. Run only on an available desktop with --open-game-window.");
const refresh = process.argv.find(arg => arg.startsWith("--refresh="))?.slice(10);
if (refresh !== undefined && (mode !== "dynamic" || !["events", "recheck", "hybrid"].includes(refresh)))
  throw Error("Use --refresh=events|recheck|hybrid only with dynamic");
const gamePort = mode === "observer" ? await loopbackPort() : 0;
let witness;
const dir = await mkdtemp(path.join(tmpdir(), "geminiovo-verify-"));
const home = path.join(dir, "home");
const evidence = path.join(root, "build", "verification", path.basename(dir) + ".json");
const proof = { feature: mode, forge: version("forge_version"), mod: version("mod_version"), checks: [] };
let child, ended, exit, closed = false, lastError = "", endpoint, session, seq = 0;
let endpointFile;
function check(value, label, data = {}) {
  if (!value) throw Error(label);
  proof.checks.push({ label, ...data });
  console.log("PASS", label);
}
async function rpc(method, params = {}, signal = AbortSignal.timeout(25000)) {
  const reply = await fetch(endpoint.url, {
    method: "POST", signal,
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
async function switchSession(name, readOnly = false) {
  const response = await fetch(endpoint.url, { method: "DELETE", signal: AbortSignal.timeout(3000),
    headers: { Authorization: "Bearer " + endpoint.token, "MCP-Session-Id": session } });
  if (!response.ok) throw Error("Unable to release isolated MCP controller");
  session = undefined;
  await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name, version: "1" },
    ...(readOnly && { read_only: true }) });
  check((await call("companion_status")).instance_id === endpoint.instance_id, "new session checked the current world");
}
async function seed() {
  await mkdir(home);
  await writeFile(path.join(dir, "eula.txt"), "eula=true\n");
  await writeFile(path.join(dir, "server.properties"),
    "server-ip=127.0.0.1\nserver-port=" + gamePort + "\n" + (gamePort ? "online-mode=false\nenforce-secure-profile=false\n" : "") + "level-type=minecraft\\:flat\nlevel-seed=1234\ndifficulty=peaceful\nspawn-protection=0\nview-distance=3\nsimulation-distance=3\nenable-rcon=false\n");
  await writeFile(path.join(home, "binding.json"), JSON.stringify({ owner_uuid: randomUUID(), owner_name: "TestHost" }));
}

async function launch(runDir = dir, startRelease) {
  const runHome = path.join(runDir, "home");
  endpointFile = path.join(runHome, "runtime-endpoint.json");
  endpoint = session = undefined;
  closed = false;
  exit = undefined;
  lastError = "";
  const win = process.platform === "win32";
  const flags = ["--console=plain", "--no-daemon", "-x", "downloadAssets", ...(process.argv.includes("--offline") ? ["--offline"] : []), "runServer"];
  child = startRelease ? startRelease() : spawn(win ? "cmd.exe" : "./gradlew", win ? ["/d", "/c", "gradlew.bat", ...flags] : flags, {
    cwd: root, windowsHide: true, detached: !win, env: { ...process.env, GEMINI_OVO_VERIFY_DIR: runDir, GEMINI_OVO_FORGE_HOME: runHome,
      GEMINI_OVO_VERIFY_REFRESH: refresh ?? "hybrid",
      GEMINI_OVO_VERIFY_JFR: String(mode === "profile" && !process.argv.includes("--no-jfr")) },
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
  if (mode === "direct") {
    const request = (url, method, params, id) => fetch(url, {
      method: "POST", signal: AbortSignal.timeout(5000),
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
        ...(session && { "MCP-Session-Id": session }) },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
    }).catch(() => { throw Error("Local pairing request failed"); });
    const pair = endpoint.url + "/" + endpoint.token;
    const params = { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "local-client", version: "1" } };
    const denied = await request(pair + "x", "initialize", params, 1);
    check(denied.status === 401 && !(await denied.text()).includes(endpoint.token), "invalid pairing rejected privately");
    const reply = await request(pair, "initialize", params, 2);
    session = reply.headers.get("mcp-session-id");
    const init = (await reply.json()).result;
    check(session && init?.capabilities?.tools && init.instructions.includes("companion_status") &&
      init.instructions.includes("plan_query") && !init.instructions.includes(endpoint.token) &&
      (await request(pair, "notifications/initialized", {})).status === 202, "pairing opened one Streamable HTTP session");
  } else {
    await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "verify-geminiovo", version: "1" } });
  }
  const definitions = (await rpc("tools/list")).tools;
  const tools = definitions.map(t => t.name);
  if (mode === "all") check(!/ftbquests|\bquest[s_]|任务书/i.test(JSON.stringify(definitions)), "plain tools contain no quest guidance");
  let status = await call("companion_status");
  for (let i = 0; !status.world_ready && i < 50; i++) {
    await sleep(100);
    status = await call("companion_status");
  }
  check(session && status.world_ready && status.instance_id === endpoint.instance_id &&
    status.owner_bound && !status.stopped && !status.active_job_id && (restarted || !status.companion_present) &&
    ["observe", "plan_submit", "get_events", "stop"].every(t => tools.includes(t)), restarted ? "restart has no active task or stop lock" : "authenticated clean world and tools");
  return definitions;
}
async function drive() {
  if (mode === "profile") {
    proof.mobSpawning = !process.argv.includes("--no-spawning");
    if (!proof.mobSpawning) child.stdin.write("gamerule doMobSpawning false\n");
    await measure("absent", () => sleep(3000));
  }
  if (mode === "profile") await measure("join", () => call("companion_join"));
  else await call("companion_join");
  const status = await call("companion_status");
  check(status.companion_present && status.alive && status.position, "join visible in companion_status");
  let origin = status.position;
  if (mode === "all") {
    const { compareSpace } = await import("./verify-space.mjs");
    await compareSpace({ call, check, sleep, consoleCmd: line => child.stdin.write(line + "\n") });
  }
  if (mode === "all" || mode === "cursor") {
    const { verifyCursor } = await import("./verify-cursor.mjs");
    await verifyCursor({ home, call, switchSession, check, command: line => child.stdin.write(line + "\n") });
    await switchSession("verify-geminiovo");
  }
  if (mode === "all" || mode === "session") {
    const { verifySession } = await import("./verify-session.mjs");
    await verifySession({ endpoint, session, home, call, check, command: line => child.stdin.write(line + "\n") });
    await switchSession("verify-geminiovo");
    origin = (await call("companion_status")).position;
  }
  if (mode === "profile") {
    await measure("idle", () => sleep(3000));
    await measure("warm_idle", () => sleep(5000));
    await measure("rejoin", async () => {
      await call("companion_leave");
      await call("companion_join");
      origin = (await call("companion_status")).position;
    });
    for (const query of [
      { scope: "world", radius: 32 },
      { scope: "blocks", radius: 32, vertical_radius: 32, item_filter: "minecraft:dirt", limit: 128 },
      { scope: "schematic", radius: 6 },
      { scope: "catalog", kind: "recipes", limit: 32 },
    ]) await measure(query.scope, async () => {
      for (let i = 0; i < 32; i++) await call("observe", { ...query, compact: true });
    });
    await measure("unreachable", async () => {
      for (let i = 0; i < 16; i++) {
        const result = await call("plan_submit", { request_id: "blocked-" + i, wait_s: 10,
          budget: { max_ticks: 100, break_budget: 0, place_budget: 0 },
          steps: [{ id: "go", type: "move_to", pos: { x: origin.x + 28, y: origin.y + 24, z: origin.z + 28 }, range: 0.5 }] });
        check(["blocked", "failed", "paused"].includes(result.status), "inaccessible target stops", { status: result.status });
      }
    });
  }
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
  if (mode === "all" || mode === "goals" || mode === "journey") {
    const { verifyGoals } = await import("./verify-goals.mjs");
    await verifyGoals({ call, check, command: line => child.stdin.write(line + "\n") });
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
  if (mode === "observer") {
    witness = await startWitness(root, dir, gamePort, process.argv.includes("--offline"));
    await witness.wait("joined");
    child.stdin.write("gamemode spectator Witness\ntp Witness " + [origin.x + 4.5, origin.y + 1, origin.z - 2.5, 51, 15].join(" ") + "\n");
    await witness.wait("render.csv");
    check(true, "independent client rendered the remote companion");
    await sleep(1200);
  }
  if (mode === "all" || mode === "precision" || mode === "observer") {
    const start = (await call("companion_status")).position;
    const support = { ...start, z: start.z + 3 };
    const at = (dx, dz = 2) => ({ ...start, x: start.x + dx, z: start.z + dz });
    const cells = [[-1, "oak_slab", { type: "top" }], [0, "oak_slab", { type: "bottom" }],
      [1, "oak_stairs", { half: "top", facing: "south" }]];
    const read = async (id, pos) => (await call("observe", { scope: "blocks", block_pos: pos, radius: 1,
      vertical_radius: 1, item_filter: "minecraft:" + id, detail: "full" })).blocks.blocks.find(b =>
        b.pos.x === pos.x && b.pos.z === pos.z && b.pos.y === pos.y);
    child.stdin.write("fill " + [start.x - 1, start.y, support.z, start.x + 1, start.y, support.z].join(" ") +
      " minecraft:stone\ngive @a minecraft:oak_slab 2\ngive @a minecraft:oak_stairs 1\n");
    for (let i = 0; i < 40 && !(await read("stone", support)); i++) await sleep(100);
    check(await read("stone", support), "precision backstop ready");
    const steps = cells.map(([x, id, expect], i) => ({ id: "p" + i, type: "place_block", pos: at(x),
      face: "north", aim: { u: 0.5, v: i === 1 ? 0.24 : 0.76, tolerance: 0.09, yaw: 0, yaw_tolerance: 35 },
      expect_state: expect, item_id: "minecraft:" + id, auto_equip: true, auto_approach: true }));
    const began = performance.now();
    const outcome = await call("plan_submit", { request_id: "precision", wait_s: 12, steps,
      budget: { max_ticks: 200, max_steps: steps.length, break_budget: 0, place_budget: steps.length } });
    const ms = Math.round(performance.now() - began);
    const states = [];
    for (const [x, id] of cells) states.push((await read(id, at(x)))?.properties ?? {});
    console.log("Precision", outcome.status, states, ms);
    check(outcome.status === "completed" && cells.every(([, , expected], i) =>
      Object.entries(expected).every(([k, v]) => states[i][k] === v)), "same face supports distinct hit regions and orientation", { states, ms });
    const impossible = at(-1, -2);
    child.stdin.write("give @a minecraft:oak_slab 1\n");
    const count = async () => (await call("observe", { scope: "inventory", item_filter: "minecraft:oak_slab" }))
      .inventory.reduce((n, item) => n + item.count, 0);
    for (let i = 0; i < 40 && !(await count()); i++) await sleep(100);
    check(await count() === 1, "one remaining item for negative control");
    const rejected = await call("plan_submit", { request_id: "wrong-state", wait_s: 8,
      steps: [{ ...steps[0], pos: impossible, face: "up", aim: { u: 0.5, v: 0.5 }, auto_approach: false }],
      budget: { max_ticks: 120, max_steps: 1, break_budget: 0, place_budget: 1 } });
    const negative = await call("plan_query", { request_id: "wrong-state", detail: "summary" });
    console.log("Impossible placement", rejected.status, "remaining", await count());
    check(rejected.status === "failed" && /Placement preview/.test(negative.detail) && !(await read("oak_slab", impossible)) && await count() === 1,
      "incompatible native state rejected before use");

    // A different item and surface axis, followed by a moving off-hand hold and explicit cancellation.
    const across = at(1, -2);
    child.stdin.write("setblock " + [across.x, across.y, across.z - 1].join(" ") +
      " minecraft:stone\ngive @a[name=!Witness] minecraft:oak_stairs 1\n");
    for (let i = 0; i < 40 && !(await read("stone", at(1, -3))); i++) await sleep(100);
    const flipped = await call("plan_submit", { request_id: "opposite", wait_s: 10,
      steps: [{ ...steps[2], pos: across, face: "south", aim: { u: 0.5, v: 0.28, yaw: 180, yaw_tolerance: 40 },
        expect_state: { facing: "north", half: "bottom" } }],
      budget: { max_ticks: 160, max_steps: 1, break_budget: 0, place_budget: 1 } });
    const opposite = (await read("oak_stairs", across))?.properties;
    check(flipped.status === "completed" && opposite?.facing === "north" && opposite.half === "bottom",
      "opposite view across yaw wrap and lower side hit", { opposite });
    const log = at(-2, 1);
    child.stdin.write("give @a[name=!Witness] minecraft:birch_log 1\nitem replace entity @a[name=!Witness] weapon.offhand with minecraft:shield\n");
    for (let i = 0; i < 40 && !(await call("observe", { scope: "inventory", item_filter: "minecraft:birch_log" })).inventory.length; i++) await sleep(100);
    const before = (await call("companion_status", { include_metrics: true })).metrics;
    const flow = [
      { id: "side", type: "move_to", pos: at(-2, -1), range: 0.5, sneak: true },
      { id: "axis", type: "place_block", pos: log, face: "up", aim: { u: 0.32, v: 0.67, tolerance: 0.12 },
        expect_state: { axis: "y" }, item_id: "minecraft:birch_log", auto_equip: true, sneak: true },
      { id: "guard", type: "use_item", hand: "off_hand", end_mode: "hold" },
      { id: "walk", type: "move_to", pos: at(0, -1), range: 0.5 },
      { id: "lower", type: "use_item", hand: "off_hand", end_mode: "cancel" },
      { id: "turn", type: "look_at", pos: at(3, 0) },
      { id: "back", type: "look_at", pos: at(-3, -2) }
    ];
    const move = await call("plan_submit", { request_id: "moving", wait_s: 18, steps: flow,
      budget: { max_ticks: 330, max_steps: flow.length, break_budget: 0, place_budget: 1 } });
    const done = await call("plan_query", { request_id: "moving", detail: "summary" });
    const after = await call("companion_status", { include_metrics: true });
    const m = after.metrics;
    console.log("Movement", move.status, done.completed_steps, (done.detail ?? "").replace(/[^A-Za-z _]/g, "").slice(0, 80));
    console.log("Axis and final offset", (await read("birch_log", log))?.properties?.axis, after.position.x - start.x, after.position.z - start.z);
    check(move.status === "completed" && done.completed_steps === flow.length && (await read("birch_log", log))?.properties?.axis === "y"
      && after.position.x === start.x && after.position.z === start.z - 1, "one plan walks, places on a different axis, holds offhand while moving, cancels and turns",
      { steps: done.completed_steps, ticks: m.physics_advance_count - before.physics_advance_count,
        tickMedianMs: m.tick_median_ms, tickP95Ms: m.tick_p95_ms, lookahead: m.lookahead.attempts - before.lookahead.attempts });

  }
  if (mode === "observer") {
    await sleep(1100);
    const metrics = await witness.metrics();
    console.log("Rendered", metrics);
    check(metrics.samples > 5 && metrics.swingSamples > 0 && metrics.pitchSpan > 3 && metrics.headBodyMax > 1 &&
      metrics.crouching > 0 && metrics.using > 0 && metrics.movingWhileUsing > 0 && metrics.released,
      "remote player rendered head, body, swing, crouch and moving use followed by cancellation", metrics);
    if (process.argv.includes("--capture")) await witness.capture(evidence.replace(/\.json$/, ".png"));
  }
  if (mode === "all" || mode === "objective") {
    origin = (await call("companion_status")).position;
    const stock = async id => (await call("observe", { scope: "inventory", item_filter: id }))
      .inventory.reduce((sum, entry) => sum + entry.count, 0);
    child.stdin.write("give @a minecraft:birch_log 2\n");
    for (let i = 0; i < 40 && await stock("minecraft:birch_log") < 2; i++) await sleep(100);
    check(await stock("minecraft:birch_log") === 2, "objective starts with raw inputs only");
    const args = { request_id: "objective", wait_s: 12, budget: { max_steps: 12, max_ticks: 200 },
      objective: { inventory: { "minecraft:stick": 8 }, main_hand: "minecraft:stick",
        position: { ...origin, z: origin.z - 5 }, allow_craft: true } };
    const result = await call("plan_submit", args);
    const now = await call("companion_status");
    const query = await call("plan_query", { job_id: result.job_id, detail: "summary" });
    console.log("objective", result.status, query.completed_steps, query.detail);
    const hand = (await call("get_events", { brief_state: true, summary: true })).brief_state.main_hand;
    check(result.status === "completed" && hand?.item_id === "minecraft:stick" && await stock("minecraft:stick") >= 8 &&
      now.position.z === origin.z - 5, "one objective acquires, equips and moves", { status: result.status, actions: query.completed_steps });
    check((await call("plan_submit", { ...args, wait_s: 0 })).deduplicated &&
      await stock("minecraft:birch_log") === 1, "same objective request does not repeat consumption");
    const satisfied = await call("plan_submit", { ...args, request_id: "already-supplied" });
    check(satisfied.status === "completed" &&
      (await call("plan_query", { job_id: satisfied.job_id, detail: "summary" })).completed_steps === 0,
      "already true conditions require no action");

    // Change inventory only after movement begins. The original instruction must recover on its own.
    const goal = { ...args.objective, position: { ...now.position, z: now.position.z - 10 } };
    const disturbed = await call("plan_submit", { ...args, objective: goal, request_id: "disturbed", wait_s: 0 });
    let moved = false;
    for (let i = 0; i < 100; i++) {
      const status = await call("companion_status");
      if (status.active_job_id === disturbed.job_id && status.position.z < now.position.z) { moved = true; break; }
      await sleep(40);
    }
    check(moved, "companion starts toward objective with existing stock");
    child.stdin.write("clear @a minecraft:stick 4\n");
    for (let i = 0; i < 20 && await stock("minecraft:stick") !== 4; i++) await sleep(40);
    check(await stock("minecraft:stick") === 4, "external removal verified during approach");
    const recovered = await call("get_events", { job_id: disturbed.job_id, wait_s: 12, after: disturbed.next_cursor ?? 0,
      wait_mode: "attention", brief_state: true, summary: true });
    const actual = await call("plan_query", { job_id: disturbed.job_id, detail: "summary" });
    const final = await call("companion_status");
    check(actual.status === "completed" && actual.completed_steps >= 3 && await stock("minecraft:stick") === 8 &&
      final.position.z === goal.position.z && recovered.brief_state.main_hand?.item_id === "minecraft:stick",
      "same job detects a new deficit and restores it without another submission", { actions: actual.completed_steps });
    child.stdin.write("give @a minecraft:bone 1\n");
    for (let i = 0; i < 40 && !(await stock("minecraft:bone")); i++) await sleep(50);
    const other = { inventory: { "minecraft:bone_meal": 3 } };
    const denied = await call("plan_submit", { request_id: "no-consumption", objective: other, wait_s: 5 });
    check(denied.status === "paused" && await stock("minecraft:bone") === 1, "no implicit recipe authorization");
    const tooShort = await call("plan_submit", { request_id: "budget-short", wait_s: 5,
      objective: { ...other, main_hand: "minecraft:bone_meal", allow_craft: true }, budget: { max_steps: 1 } });
    check(tooShort.status === "paused" && await stock("minecraft:bone") === 1,
      "insufficient action budget preserves unspent raw input");
    const made = await call("plan_submit", { request_id: "other-output", objective: { ...other, allow_craft: true }, wait_s: 5 });
    check(made.status === "completed" && await stock("minecraft:bone_meal") === 3 && await stock("minecraft:bone") === 0,
      "independent recipe verified by input and output");
    // Out of the idle sweep radius. The goal provides neither the drop position nor a recipe.
    const here = (await call("companion_status")).position;
    child.stdin.write("summon minecraft:item " + [here.x + 6.5, here.y + 0.2, here.z + 0.5].join(" ") +
      ' {Item:{id:"minecraft:clay_ball",Count:4b},PickupDelay:0s}\n');
    for (let i = 0; i < 40; i++) {
      const world = await call("observe", { scope: "world", radius: 10 });
      if (JSON.stringify(world).includes("minecraft:clay_ball")) break;
      await sleep(50);
    }
    const pickup = await call("plan_submit", { request_id: "pickup-supply", wait_s: 15,
      objective: { inventory: { "minecraft:clay": 1 }, allow_craft: true, pickup_radius: 9 },
      budget: { max_ticks: 260, max_steps: 4 } });
    const picked = await call("plan_query", { job_id: pickup.job_id, detail: "summary" });
    console.log("pickup supply", pickup.status, picked.completed_steps, picked.detail);
    check(pickup.status === "completed" && picked.completed_steps >= 2 &&
      await stock("minecraft:clay") === 1 && await stock("minecraft:clay_ball") === 0,
      "locate and collect a missing ingredient then verify an independent output", { actions: picked.completed_steps });
    const interrupted = await call("plan_submit", { request_id: "cancel-objective", objective: { position: origin } });
    await call("stop");
    const replacement = await call("plan_submit", { request_id: "new-objective", objective: other, wait_s: 5 });
    check(replacement.status === "completed" &&
      (await call("plan_query", { job_id: interrupted.job_id, detail: "summary" })).status === "stopped",
      "stop cancels unfinished objective and accepts a new one");
    origin = (await call("companion_status")).position;
  }
  // The objective journey listens from cursor zero. Run fixtures that publish global
  // stop or protection events afterwards so their history cannot wake its wait.
  if (mode === "all" || mode === "feedback") {
    if (mode === "all") {
      // Earlier mining can leave dirt in the inventory. Feedback uses dirt as its absent-item control.
      const dirt = async () => (await call("observe", { scope: "inventory", item_filter: "minecraft:dirt" }))
        .inventory.reduce((sum, stack) => sum + stack.count, 0);
      const carried = await dirt();
      if (carried) child.stdin.write("clear @a minecraft:dirt\n");
      for (let i = 0; i < 40 && await dirt(); i++) await sleep(50);
      check(await dirt() === 0, "no dirt carried into the feedback fixture", { carried });
    }
    const { verifyFeedback } = await import("./verify-feedback.mjs");
    await verifyFeedback({ call, check, command: line => child.stdin.write(line + "\n"), home, switchSession });
  }
  if (mode === "all" || mode === "positions") {
    const { verifyPositions } = await import("./verify-positions.mjs");
    await verifyPositions({ call, check, command: line => child.stdin.write(line + "\n") });
  }
  if (mode === "all" || mode === "refs") {
    const { verifyRefs } = await import("./verify-refs.mjs");
    await verifyRefs({ call, check, command: line => child.stdin.write(line + "\n") });
  }
  if (mode === "all" || mode === "initiative") {
    const { x, y: base, z } = (await call("companion_status")).position;
    const y = base + 8;
    const lever = { x: x + 6, y, z: z + 1 };
    child.stdin.write([
      "clear @a", "difficulty peaceful",
      "fill " + [x-3,y-1,z-3,x+9,y-1,z+4].join(" ") + " stone",
      "setblock " + [lever.x,y,lever.z].join(" ") + " lever[face=floor,powered=false]",
      "tp @a " + [x+0.5,y,z+0.5].join(" "), ""
    ].join("\n"));
    for (let i = 0; i < 40 && (await call("companion_status")).position.y !== y; i++) await sleep(75);
    const idle = (after, wait_s = 4) => call("get_events", { after, wait_s, wait_mode: "initiative", compact: true });
    const initial = await idle((await call("get_events")).cursor);
    const scene = response => response.events.findLast(e => e.type === "idle_scene");
    check(scene(initial)?.scene_id && initial.brief_state.position.y === y, "idle context before any instruction");
    if (mode === "all") check(!/\bquest[s_]|任务书/i.test(JSON.stringify(initial)), "ordinary idle scene contains no quest fields");
    const still = await idle(initial.cursor, 1.2);
    check(!scene(still) && !still.brief_state, "unchanged surroundings do not resend a scene or state");
    const waiting = idle(still.cursor);
    child.stdin.write("summon minecraft:item " + [x+6.5,y+0.2,z+0.5].join(" ") +
      ' {Item:{id:"minecraft:clay_ball",Count:4b},PickupDelay:0s}\n');
    const offer = await waiting;
    const resource = "minecraft:clay_ball";
    check(scene(offer)?.drops?.[resource] === 4, "nearby supply wakes the controller without owner chat");
    const args = { request_id: "scene-pickup", scene_id: scene(offer).scene_id, after: offer.cursor,
      wait_s: 12, compact: true, watch_items: [resource, "minecraft:coal"],
      budget: { max_ticks: 190, max_steps: 8, break_budget: 0, place_budget: 0 },
      steps: [{ id: "gather", type: "loop", max_iterations: 3, condition: "drop_present", item_id: resource, radius: 8,
        body_steps: [{ id: "take", type: "collect_drops", item_id: resource, radius: 8 }] },
        { id: "inspect", type: "branch", condition: "block_present", pos: lever, block_ids: ["minecraft:lever"],
          then_steps: [{ id: "press", type: "use_block", pos: lever, empty_hand: true }] }] };
    const result = await call("plan_submit", args);
    const inventory = await call("observe", { scope: "inventory", after: offer.cursor, compact: true });
    const powered = async () => (await call("observe", { scope: "blocks", block_pos: lever, radius: 1,
      vertical_radius: 1, item_filter: "minecraft:lever", detail: "full" })).blocks.blocks[0]?.properties.powered;
    const counts = result.brief_state?.inventory_counts;
    if (result.status !== "completed") console.log("scene", result.status, result.brief_state?.job?.pause_reason);
    check(result.status === "completed" && counts?.[resource] === 4 && counts["minecraft:coal"] === 0 &&
      result.brief_state.free_slots === 35 && inventory.inventory.some(i => i.item_id === resource && i.count === 4) &&
      inventory.events.some(e => e.job_id === result.job_id && e.type === "plan_completed") && await powered() === "true",
      "one submission chooses using live drops and block, returns selected counts and preserves events");
    const duplicate = await call("plan_submit", { ...args, wait_s: 0 });
    check(duplicate.deduplicated && duplicate.job_id === result.job_id, "consumed scene still deduplicates before validation");
    const stale = async (id, scene_id) => {
      const r = await rpc("tools/call", { name: "plan_submit", arguments: { ...args, scene_id, request_id: id } });
      return JSON.parse(r.content[0].text).error_code === "STALE_SCENE";
    };
    const next = await idle(inventory.cursor);
    await call("stop");
    check(await stale("stale-after-stop", scene(next).scene_id) && !(await call("companion_status")).active_job_id,
      "stopping discards an idle proposal even before it has a job");
    const unknown = await call("plan_submit", { request_id: "unknown-target", wait_s: 5, compact: true,
      steps: [{ id: "check", type: "branch", condition: "!block_present", pos: lever,
        block_ids: ["geminiovo:unregistered_probe"], then_steps: [{ id: "toggle", type: "use_block", pos: lever }] }] });
    check(unknown.status === "paused" && unknown.brief_state?.job.pause_reason === "unknown_effects" &&
      await powered() === "true", "negation of an unknown target cannot authorize an action");

    // Force a full hotbar, then occupy the newly emptied hand between verified presses.
    child.stdin.write(Array.from({ length: 9 }, (_, slot) =>
      "item replace entity @a hotbar." + slot + " with minecraft:stick 1\n").join(""));
    const stock = async () => (await call("observe", { scope: "inventory", compact: true })).inventory;
    for (let i = 0; i < 40 && (await stock()).filter(i => i.item_id === "minecraft:stick").length !== 9; i++) await sleep(50);
    const hold = call("plan_submit", { request_id: "empty-hand", wait_s: 10, compact: true,
      budget: { max_ticks: 160, max_steps: 1, break_budget: 0, place_budget: 0 },
      watch_items: ["minecraft:stick","minecraft:coal"],
      steps: [{ id: "press", type: "use_block", pos: lever, empty_hand: true, use_ticks: 48 }] });
    for (let i = 0; i < 50 && await powered() !== "false"; i++) await sleep(35);
    child.stdin.write("item replace entity @a weapon.mainhand with minecraft:coal 1\n");
    const finished = await hold;
    const job = await call("plan_query", { job_id: finished.job_id });
    const clicks = job.receipt.operations.filter(o => o.kind === "use_block");
    const after = await stock();
    check(job.status === "completed" && clicks.length === 12 && clicks.every((o, i) =>
      !i || o.issued_at_tick - clicks[i-1].issued_at_tick >= 4) && await powered() === "true" &&
      after.some(i => i.item_id === "minecraft:coal" && i.slot >= 9) &&
      after.filter(i => i.item_id === "minecraft:stick").length === 9 &&
      finished.brief_state.inventory_counts["minecraft:coal"] === 1,
      "hand occupied during hold is emptied safely, all stacks and press spacing verified", { clicks: clicks.length });
    const full = await call("observe", { scope: "inventory", include_menu: true, compact: true });
    const bytes = obj => Buffer.byteLength(JSON.stringify(obj));
    const watched = bytes({ inventory_counts: finished.brief_state.inventory_counts, free_slots: finished.brief_state.free_slots });
    check(watched < bytes(full), "compare stock information with the separate slot and menu query",
      { watchedBytes: watched, inventoryMenuBytes: bytes(full) });
    console.log("Stock feedback bytes", watched, "separate inventory and menu bytes", bytes(full));
    origin = (await call("companion_status")).position;
  }
  if (mode === "all" || mode === "continuity") {
    const { x, y: base, z } = (await call("companion_status")).position;
    const y = base + 9;
    const lever = { x: x + 1, y, z };
    const outside = { x, y: y - 1, z: z - 1 };
    const read = async (name, pos) => (await call("observe", { scope: "blocks", block_pos: pos,
      radius: 1, vertical_radius: 1, detail: "full", item_filter: "minecraft:" + name })).blocks.blocks
      .find(b => b.pos.x === pos.x && b.pos.y === pos.y && b.pos.z === pos.z);
    child.stdin.write("clear @a\nfill " + [x-2,y-1,z,x+2,y-1,z+3].join(" ") + " stone\n" +
      "setblock " + [x+1,y,z].join(" ") + " lever[face=floor,powered=false]\n" +
      "tp @a " + [x+0.5,y,z+0.5].join(" ") + "\n");
    for (let i = 0; i < 40 && (await call("companion_status")).position.y !== y; i++) await sleep(100);
    check((await read("lever", lever))?.properties.powered === "false", "raised edge and unpowered lever ready");
    const act = async (id, step, places = 0) => {
      const result = await call("plan_submit", { request_id: id, steps: [{ id, ...step }], wait_s: 9,
        budget: { max_ticks: 140, max_steps: 1, place_budget: places, break_budget: 0 } });
      const job = await call("plan_query", { job_id: result.job_id });
      console.log(id, job.status, job.receipt?.operations?.length, job.detail?.replace(/[^a-zA-Z ]/g, "").slice(0,100));
      return { result, job };
    };
    const miss = await act("unchanged", { type: "use_block", pos: { x, y: y - 1, z }, face: "up" });
    const held = await act("repeat", { type: "use_block", pos: lever, use_ticks: 8, end_mode: "release" });
    const off = (await read("lever", lever))?.properties.powered === "false";
    const hold = async id => {
      const r = await call("plan_submit", { request_id: id, steps: [{ id, type: "use_block", pos: lever, use_ticks: 120 }],
        budget: { max_steps: 1, max_ticks: 160, break_budget: 0, place_budget: 0 } });
      for (let i = 0; i < 50; i++) {
        if ((await read("lever", lever))?.properties.powered === "true") return r.job_id;
        await sleep(35);
      }
      throw Error("No first press on lever");
    };
    const interrupted = await hold("interrupt");
    await call("stop");
    const stopped = await call("plan_query", { job_id: interrupted });
    await sleep(500);
    const afterStop = await call("plan_query", { job_id: interrupted });
    const writes = stopped.receipt.operations.length;
    check(stopped.status === "stopped" && writes > 0 && writes < 30 && afterStop.receipt.operations.length === writes &&
      (await read("lever", lever))?.properties.powered === String(writes % 2 === 1),
      "stop preserves settled presses and emits no delayed click");
    child.stdin.write("setblock " + [x+1,y,z].join(" ") + " lever[face=floor,powered=false]\n");
    for (let i = 0; i < 40 && (await read("lever", lever))?.properties.powered !== "false"; i++) await sleep(50);
    const replaced = await hold("replacement");
    child.stdin.write("setblock " + [x+1,y,z].join(" ") + " minecraft:stone_button[face=floor,powered=false]\n");
    await sleep(550);
    const changed = await call("plan_query", { job_id: replaced });
    check(changed.status === "failed" && changed.receipt.operations.length >= 1 &&
      (await read("stone_button", lever))?.properties.powered === "false", "replacement is never clicked by the old hold");
    child.stdin.write("give @a minecraft:cobblestone 1\n");
    const count = async () => (await call("observe", { scope: "inventory", item_filter: "minecraft:cobblestone" }))
      .inventory.reduce((n, item) => n + item.count, 0);
    for (let i = 0; i < 40 && await count() !== 1; i++) await sleep(100);
    check(await count() === 1, "single building block ready");
    const edge = await act("overhang", { type: "place_block", pos: outside, face: "north",
      auto_equip: true, item_id: "minecraft:cobblestone", auto_approach: true, sneak: true }, 1);
    await sleep(400);
    const pos = (await call("companion_status")).position;
    check(edge.job.status === "completed" && pos.y === y && await read("cobblestone", outside) &&
      await count() === 0, "outward placement uses the exposed side without falling or double spending");
    const ops = held.job.receipt.operations;
    check(off && held.job.status === "completed" && ops.length === 2 &&
      ops.every(op => op.effects === "confirmed") && ops[1].issued_at_tick - ops[0].issued_at_tick >= 4,
      "eight ticks of use produce two confirmed clicks four ticks apart");
    check(miss.job.status === "failed" && miss.result.events.some(event =>
      event.type === "plan_failed" && event.job_id === miss.job.job_id && event.status === "failed"),
      "unchanged target publishes a failure for its own job");
    // An attacker on the platform knocks the player towards the drop. The destination
    // beside the attacker has support even when the airborne player's feet do not.
    child.stdin.write("difficulty normal\nsummon minecraft:husk " + [x-1,y,z+2.5].join(" ") +
      " {NoAI:1b,Silent:1b,PersistenceRequired:1b}\ntp @a " + [x-1,y,z+0.42].join(" ") + "\n");
    await sleep(400);
    const hp = (await call("companion_status")).health;
    child.stdin.write("damage @a[limit=1] 2 minecraft:mob_attack by @e[type=husk,sort=nearest,limit=1]\n");
    let peak = y, low = y, minHealth = hp;
    for (let i = 0; i < 25; i++) {
      await sleep(60);
      const sample = await call("companion_status");
      minHealth = Math.min(minHealth, sample.health);
      const here = sample.position;
      peak = Math.max(peak, here.y);
      low = Math.min(low, here.y);
    }
    const rescued = await call("companion_status");
    console.log("Edge impact", hp - minHealth, "rise", peak-y, "drop", y-low, "inward", rescued.position.z-z);
    check(minHealth < hp && low === y && rescued.position.z >= z && rescued.position.y === y,
      "real hostile hit at the edge leaves the player on the platform");
    child.stdin.write("difficulty peaceful\n");
    origin = rescued.position;
  }
  if (mode === "all" || mode === "footing") {
    const { x, y: base, z } = (await call("companion_status")).position;
    const y = base + 8;
    const at = (dx, dy, dz) => ({ x: x + dx, y: y + dy, z: z + dz });
    const lever = at(-5, 1, 1);
    const read = async (name, pos) => (await call("observe", { scope: "blocks", block_pos: pos,
      radius: 1, vertical_radius: 1, detail: "full", item_filter: "minecraft:" + name })).blocks.blocks
      .find(b => b.pos.x === pos.x && b.pos.y === pos.y && b.pos.z === pos.z);
    // A full-height approach and a 15/16-height floor with outlines but no body collision above it.
    child.stdin.write([
      "clear @a",
      "scoreboard objectives add ovo_crouch minecraft.custom:minecraft.sneak_time",
      "item replace entity @a weapon.mainhand with minecraft:wheat_seeds 1",
      `fill ${x-6} ${y} ${z-5} ${x+6} ${y} ${z+6} stone`,
      `fill ${x-4} ${y-1} ${z-4} ${x+4} ${y-1} ${z+4} oak_slab[type=bottom]`,
      `fill ${x-4} ${y} ${z-4} ${x+4} ${y} ${z+4} farmland[moisture=7]`,
      `fill ${x-4} ${y+1} ${z-4} ${x+4} ${y+1} ${z+4} wheat[age=0]`,
      `setblock ${x-1} ${y+1} ${z} air`,
      `setblock ${x-1} ${y} ${z} water`,
      `setblock ${lever.x} ${lever.y} ${lever.z} lever[face=floor,powered=false]`,
      `tp @a ${x-4.5} ${y+1} ${z+6.5}`, ""
    ].join("\n"));
    for (let i = 0; i < 40 && (await call("companion_status")).position.y !== y + 1; i++) await sleep(100);
    const start = (await call("companion_status")).position;
    check(start.x === x-5 && start.y === y+1 && start.z === z+6 &&
      (await read("lever", lever))?.properties.powered === "false" &&
      await read("farmland", at(2, 0, -2)) && await read("wheat", at(2, 1, -2)), "partial floor fixture ready");
    const run = async (id, step) => {
      const result = await call("plan_submit", { request_id: id, wait_s: 12, steps: [{ id, ...step }],
        budget: { max_steps: 1, max_ticks: 200, break_budget: 0, place_budget: 0 } });
      const query = await call("plan_query", { job_id: result.job_id, detail: "summary" });
      const here = (await call("companion_status")).position;
      if (result.status !== "completed" || query.status !== "completed" || query.completed_steps !== 1) {
        const expanded = query.detail?.match(/expanded=\d+/)?.[0] ?? "no expansion count";
        throw Error(`${id} ${query.status} (${query.pause_reason}, ${expanded}) at offset ${here.x-x},${here.y-y},${here.z-z}`);
      }
      return here;
    };
    // Read the game's own per-tick statistic. Retain only the count, never player names or log lines.
    const sneakTicks = async () => {
      let tail = "";
      const receive = chunk => { tail = (tail + chunk).slice(-2048); };
      child.stdout.on("data", receive);
      try {
        child.stdin.write("scoreboard players get @a[limit=1] ovo_crouch\n");
        for (let i = 0; i < 40; i++) {
          await sleep(75);
          const score = tail.match(/\b(\d+) \[ovo_crouch\]/);
          if (score) return Number(score[1]);
        }
        throw Error("No vanilla sneak_time reading after explicit sneak");
      } finally {
        child.stdout.off("data", receive);
      }
    };
    const held = await run("held-sneak", { type: "move_to", pos: at(-3, 1, 6), range: 0.45, sneak: true });
    const baseline = await sneakTicks();
    check(held.x === x-3 && held.z === z+6 && held.y === y+1 && baseline > 0,
      "explicit sneak advances vanilla sneak time", { ticks: baseline });
    const rim = await run("along-rim", { type: "move_to", pos: at(-1, 1, 6), range: 0.45 });
    const added = await sneakTicks() - baseline;
    check(rim.x === x-1 && rim.z === z+6 && rim.y === y+1 && added === 0,
      "supported walk parallel to a drop adds no sneak ticks", { ticks: added });
    for (const [id, dx, dy, dz] of [
      ["flat-control", 2, 1, 5], ["enter-partial", 2, 1, -2],
      ["cross-partial", 0, 1, -2], ["reported-foot", 3, 0, 1]
    ]) {
      const here = await run(id, { type: "move_to", pos: at(dx, dy, dz), range: 0.45 });
      check(here.x === x + dx && here.z === z + dz && here.y === (id === "flat-control" ? y+1 : y),
        id + " reaches the expected foot cell");
    }
    const hand = (await call("get_events", { brief_state: true, summary: true })).brief_state.main_hand;
    check(hand?.item_id === "minecraft:wheat_seeds" && hand.count === 1, "approach starts with a placeable item");
    const after = await run("reach-from-partial", { type: "use_block", pos: lever, auto_approach: true, empty_hand: true });
    const seeds = (await call("observe", { scope: "inventory", item_filter: "minecraft:wheat_seeds" })).inventory;
    check(seeds.reduce((n, item) => n + item.count, 0) === 1, "empty-hand interaction preserves the held item");
    check(after.x < x && after.y >= y && (await read("lever", lever))?.properties.powered === "true" &&
      await read("farmland", at(2, 0, -2)) && await read("wheat", at(2, 1, -2)),
      "approach from a partial floor reaches the lever with the crossing intact");
    const { verifyArrival } = await import("./verify-arrival.mjs");
    origin = await verifyArrival({ call, check, child });
  }
  if (mode === "all" || mode === "scaffold") {
    const { verifyScaffold } = await import("./verify-scaffold.mjs");
    origin = await verifyScaffold({ call, check, child });
  }
  if (mode === "all" || mode === "mixed") {
    const { verifyMixed } = await import("./verify-mixed.mjs");
    origin = await verifyMixed({ call, check, child });
  }
  let supportAfterRestart;
  if (mode === "all" || mode === "routecost") {
    const { verifyRouteCost } = await import("./verify-routecost.mjs");
    origin = await verifyRouteCost({ call, check, command: line => child.stdin.write(line + "\n") });
  }
  if (mode === "all" || mode === "dynamic") {
    const { verifyDynamic } = await import("./verify-dynamic.mjs");
    await verifyDynamic({ call, check, strategy: refresh ?? "hybrid", command: line => child.stdin.write(line + "\n") });
    origin = (await call("companion_status")).position;
  }
  if (mode === "all" || mode === "memory") {
    const { x, y: base, z } = (await call("companion_status")).position;
    const y = base + 10;
    const target = { x: x + 2, y, z };
    const stock = async id => (await call("observe", { scope: "inventory", item_filter: "minecraft:" + id }))
      .inventory.reduce((sum, entry) => sum + entry.count, 0);
    const read = async (name, pos) => (await call("observe", { scope: "blocks", block_pos: pos,
      radius: 1, vertical_radius: 1, detail: "full", item_filter: "minecraft:" + name })).blocks.blocks
      .find(b => b.pos.x === pos.x && b.pos.y === pos.y && b.pos.z === pos.z);
    const history = async args => (await call("observe", { scope: "spatial", ...args })).spatial;
    child.stdin.write("clear @a\nfill " + [x-1,y-1,z-1,x+2,y-1,z+1].join(" ") + " stone\n" +
      "tp @a " + [x+0.5,y,z+0.5].join(" ") + "\ngive @a birch_log 1\n");
    for (let i = 0; i < 40 && await stock("birch_log") !== 1; i++) await sleep(100);
    check(await stock("birch_log") === 1 && (await call("companion_status")).position.y === y, "memory fixture ready");
    const place = { request_id: "memory-place", wait_s: 10, steps: [
      { id: "log", type: "place_block", pos: target, item_id: "minecraft:birch_log", auto_equip: true, face: "up" }],
      budget: { max_ticks: 160, max_steps: 1, place_budget: 1, break_budget: 0 } };
    const placed = await call("plan_submit", place);
    check(placed.status === "completed" && await stock("birch_log") === 0 &&
      (await read("birch_log", target))?.properties.axis === "y", "one upright log placed and consumed");
    const remembered = await history({ block_pos: target });
    check(remembered?.entries.length === 1 && remembered.entries[0].source === "place_block" &&
      remembered.entries[0].after.block_id === "minecraft:birch_log" && remembered.entries[0].after.properties.axis === "y",
      "one confirmed placement is retrievable by target including actual properties");
    const receiptMatches = async (job, entry, source) => {
      const { receipt } = await call("plan_query", { job_id: job.job_id });
      const ops = receipt.operations.filter(op => op.kind === source && op.effects === "confirmed");
      return ops.length === 1 && entry?.source === source && entry.job_id === job.job_id &&
        entry.step_id === ops[0].step_id && entry.op_id === ops[0].op_id && entry.tick === ops[0].settled_at_tick;
    };
    check(await receiptMatches(placed, remembered.entries[0], "place_block"), "history links to the settled placement");
    const denied = await call("plan_submit", { ...place, request_id: "memory-conflict", steps: [
      { ...place.steps[0], item_id: "minecraft:cobblestone" }] });
    check(denied.status === "failed" && (await history({ block_pos: target })).entries.length === 1,
      "failed placement does not credit another write");
    const removed = await call("plan_submit", { request_id: "memory-break", wait_s: 12, steps: [
      { id: "remove", type: "break_block", pos: target }],
      budget: { max_ticks: 200, max_steps: 1, break_budget: 1, place_budget: 0 } });
    check(removed.status === "completed" && !await read("birch_log", target), "log actually removed");
    const duplicate = await call("plan_submit", { ...place, wait_s: 0 });
    const changes = (await history({ block_pos: target })).entries;
    check(duplicate.deduplicated && duplicate.job_id === placed.job_id && changes.length === 2 &&
      await receiptMatches(removed, changes[0], "break_block") && changes[0].before.properties.axis === "y" &&
      changes[0].after.block_id === "minecraft:air" && await receiptMatches(placed, changes[1], "place_block") &&
      changes[1].after.block_id === "minecraft:birch_log" && changes[1].current.block_id === "minecraft:air" &&
      changes[1].stale === true && changes[0].stale === false,
      "replaying the first request after removal preserves history separately from current air");
    const bridge = { x, y: y - 1, z: z - 2 };
    child.stdin.write("setblock " + [x,y-1,z-3].join(" ") + " stone\ngive @a cobblestone 1\n");
    for (let i = 0; i < 40 && await stock("cobblestone") !== 1; i++) await sleep(100);
    check(await stock("cobblestone") === 1 && !await read("cobblestone", bridge), "one scaffold for an unsupported destination");
    const moved = await call("plan_submit", { request_id: "memory-bridge", wait_s: 15, steps: [
      { id: "move", type: "move_to", pos: { ...bridge, y }, range: 0.5, allow_place: true }],
      budget: { max_ticks: 260, max_steps: 1, break_budget: 0, place_budget: 1 } });
    const position = (await call("companion_status")).position;
    check(moved.status === "completed" && position.x === bridge.x && position.z === bridge.z && position.y === y &&
      await stock("cobblestone") === 0 && await read("cobblestone", bridge), "navigation spends one block on the exact missing support");
    const supports = (await history({ block_pos: bridge })).entries;
    check(supports.length === 1 && supports[0].purpose === "bridge" && supports[0].after.block_id === "minecraft:cobblestone" &&
      await receiptMatches(moved, supports[0], "path_scaffold"), "navigation writes one separately attributed support");
    const idle = await call("plan_submit", { request_id: "memory-stop", steps: [{ id: "idle", type: "wait", ticks: 160 }] });
    await call("stop");
    const nearby = { block_pos: target, radius: 2, vertical_radius: 1 };
    const page = await history({ ...nearby, limit: 2 });
    const logs = await history({ ...nearby, item_filter: "minecraft:birch_log" });
    const own = await history({ source: "path_scaffold", job_id: moved.job_id });
    check((await call("plan_query", { job_id: idle.job_id })).status === "stopped" &&
      page.truncated === true && page.entries.length === 2 && page.entries[0].op_id === supports[0].op_id &&
      logs.truncated === false && logs.entries.length === 2 && own.entries.length === 1 &&
      own.entries[0].op_id === supports[0].op_id && (await history({ job_id: denied.job_id })).entries.length === 0 &&
      (await history({ job_id: idle.job_id })).entries.length === 0,
      "after stop the bounded range, block, source and job filters return only confirmed writes");
    await call("protection", { action: "set_zone", name: "memory", min: target, max: target });
    const hidden = await history({ block_pos: target });
    check(hidden.unreadable && !hidden.entries.length && (await history(nearby)).entries.length === 1,
      "protecting a cell hides both writes while preserving unrelated supports");
    supportAfterRestart = { ...supports[0], protectedCell: target };
    origin = (await call("companion_status")).position;
  }
  let checkRouteAfterRestart;
  if (mode === "all" || mode === "reroute" || mode === "journey") {
    const { verifyReroute } = await import("./verify-reroute.mjs");
    checkRouteAfterRestart = await verifyReroute({ call, check, child });
    origin = (await call("companion_status")).position;
  }
  if (mode === "all" || mode === "stop" || mode === "session" || mode === "memory" || mode === "reroute" || mode === "journey") {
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
    const persisted = await readFile(path.join(dir, "world", "data", "geminiovo_world.dat"));
    check(persisted.length > 0, "companion history saved before server shutdown");
    const instance = endpoint.instance_id;
    const retired = session;
    const world = endpoint.world_id;
    await shutdown();
    await rm(endpointFile, { force: true });
    await launch();
    await doctor(true);
    check(instance !== endpoint.instance_id && world === endpoint.world_id, "same saved world in a new server process");
    if (mode === "session" || mode === "all") {
      const response = await fetch(endpoint.url, { method: "POST", signal: AbortSignal.timeout(3000),
        headers: { Authorization: "Bearer " + endpoint.token, "Content-Type": "application/json", "MCP-Session-Id": retired },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "stop", arguments: {} } }) });
      check(response.status === 404 && (await response.json()).error?.data?.error_code === "SESSION_EXPIRED",
        "a pre-restart controller cannot write to the new instance");
    }
    await call("companion_join");
    check((await nextPlan("after-restart")).status === "completed", "fresh work runs after restart without resume");
    if (checkRouteAfterRestart) await checkRouteAfterRestart();
    if (supportAfterRestart) {
      const { spatial } = await call("observe", { scope: "spatial", job_id: supportAfterRestart.job_id });
      check(spatial.entries.length === 1 && spatial.entries[0].op_id === supportAfterRestart.op_id &&
        spatial.entries[0].purpose === "bridge" && spatial.entries[0].after.block_id === "minecraft:cobblestone" &&
        !(await call("companion_status")).active_job_id, "only historical evidence survives a clean restart");
      const query = { scope: "spatial", block_pos: supportAfterRestart.protectedCell };
      const hidden = (await call("observe", query)).spatial;
      check(hidden.unreadable && !hidden.entries.length, "memory protection survives restart");
      await call("protection", { action: "remove_zone", name: "memory" });
      check(!(await call("observe", query)).spatial.unreadable, "release only the memory fixture zone before copying the save");
    }
  }
}
async function measure(phase, run) {
  const start = Date.now();
  await run();
  const end = Date.now();
  const metrics = (await call("companion_status", { include_metrics: true })).metrics;
  const data = { phase, start, end, elapsed: end - start, peak: metrics.max_main_thread_stall_ms,
    heapMb: metrics.memory_used_mb, timing: metrics.timing, joinMicros: ["join", "rejoin"].includes(phase) ? metrics.last_join_us : undefined };
  console.log(phase, data.elapsed, "ms", "window peak", data.peak);
  proof.checks.push(data);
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
    if (mode === "profile" && !process.argv.includes("--no-jfr")) {
      const local = path.join(root, "build", "profiles");
      await mkdir(local, { recursive: true });
      await copyFile(path.join(dir, "server.jfr"), path.join(local, path.basename(dir) + ".jfr"));
    }
  }
}
async function cleanup() {
  try {
    try { if (witness) await witness.close(); } finally { await shutdown(); }
  } finally {
    if (path.dirname(dir) !== tmpdir() || !path.basename(dir).startsWith("geminiovo-verify-")) throw Error("Unexpected scratch directory");
    if (closed || !child) await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  }
}
try {
  await seed();
  if (["quests", "owner", "teams", "held", "tap", "slots", "wrappers", "remote", "controls", "supply", "space", "direct", "diagnostics"].includes(mode)) {
    const { verifyReleaseServers } = await import("./quests/release.mjs");
    await verifyReleaseServers({ root, dir, mode, version, call, rpc, switchSession, check, sleep,
      consoleCmd: line => child.stdin.write(line + "\n"),
      failedSample: data => { proof.failedSample = data; },
      async close() {
        await shutdown();
        child = endpoint = undefined;
      },
      async open(folder, start, restarted) {
        await launch(folder, start);
        const definitions = await doctor(restarted);
        return { definitions, world: endpoint.world_id, instance: endpoint.instance_id };
      }
    });
  } else {
    await launch();
    await doctor();
    if (mode !== "doctor") await drive();
  }
  if (mode === "journey" || mode === "all") {
    const { verifyJourney } = await import("./verify-journey.mjs");
    const world = endpoint.world_id;
    await verifyJourney({ call, check, switchSession, command: line => child.stdin.write(line + "\n"),
      async restartCopy(name) {
        const previous = endpoint.instance_id;
        await shutdown();
        await rm(endpointFile, { force: true });
        const copy = path.join(dir, name);
        const copyHome = path.join(copy, "home");
        await mkdir(copyHome, { recursive: true });
        await copyFile(path.join(home, "binding.json"), path.join(copyHome, "binding.json"));
        for (const file of ["world", "server.properties", "eula.txt"])
          await cp(path.join(dir, file), path.join(copy, file), { recursive: true });
        await launch(copy);
        await doctor(true);
        check(world === endpoint.world_id && previous !== endpoint.instance_id, "new process on a copy of the stopped save");
        await call("companion_join");
        return copyHome;
      }
    });
  }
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
