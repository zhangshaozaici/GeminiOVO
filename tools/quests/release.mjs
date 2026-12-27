import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, copyFile, cp, mkdir, readFile, readdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bookJourney } from "./book.mjs";
import { initiative } from "./initiative.mjs";
import { verifyRevocation } from "./revocation.mjs";
import { alternateBook, measureSession } from "./session.mjs";

const fixture = fileURLToPath(new URL("./fixture/", import.meta.url));
const win = process.platform === "win32";
const jdk = name => path.join(process.env.JAVA_HOME, "bin", win ? name + ".exe" : name);
const dependencies = [
  "architectury-9.2.14-forge", "ftb-library-forge-2001.2.12", "ftb-teams-forge-2001.3.2",
  "ftb-quests-forge-2001.4.21", "item-filters-forge-2001.1.0-build.59", "ftb-xmod-compat-forge-2.1.3"
].map(name => name + ".jar");

async function compileWitness(dir, argsFile, version, folder, witness, apiJar) {
  const options = await readFile(path.join(dir, argsFile), "utf8");
  const legacy = options.match(/^-DlegacyClassPath=(.+)$/m)?.[1].trim();
  const mappings = options.match(/^--fml.mcpVersion (.+)$/m)?.[1].trim();
  if (!legacy || !mappings) throw Error("Expected a standard Forge server installation");
  const server = version("minecraft_version") + "-" + mappings;
  const build = version("minecraft_version") + "-" + version("forge_version");
  const classes = [
    ...(apiJar ? [apiJar] : []),
    legacy, "mods/*", "libraries/net/minecraft/server/" + server + "/server-" + server + "-srg.jar",
    ...["forge", "fmlcore", "javafmllanguage", "fmlloader"].map(name =>
      "libraries/net/minecraftforge/" + name + "/" + build + "/*")
  ].join(path.delimiter);
  await mkdir(path.join(dir, "witness", "META-INF"), { recursive: true });
  await copyFile(path.join(folder, "mods.toml"), path.join(dir, "witness", "META-INF", "mods.toml"));
  await writeFile(path.join(dir, "witness", "pack.mcmeta"),
    JSON.stringify({ pack: { pack_format: 15, description: "Disposable verification witness" } }));
  const settings = { cwd: dir, windowsHide: true, stdio: "inherit" };
  execFileSync(jdk("javac"), ["-cp", classes, "-proc:none", "-encoding", "UTF-8",
    "-d", "witness", path.join(folder, witness + ".java"),
    ...(witness === "Probe106" ? ["Cells116", "Exact119", "Settle120", "Direct118", "ClickWitness"].map(id => path.join(folder, id + ".java")) : []),
    ...(witness === "Probe117" ? [path.join(folder, "Hands122.java")] : []),
    ...(["Probe88", "Probe107", "Probe112"].includes(witness) ? [path.join(fixture, "Local.java")] : [])], settings);
  execFileSync(jdk("jar"), ["cf", "mods/" + witness.toLowerCase() + ".jar", "-C", "witness", "."], settings);
}

export async function verifyReleaseServers(ctx) {
  const { root, dir, version, check, open, close, call, consoleCmd, sleep } = ctx;
  if (!process.env.JAVA_HOME || !/^javac 17\./.test(execFileSync(jdk("javac"), ["-version"], { windowsHide: true })))
    throw Error("Set JAVA_HOME to a JDK 17 installation");
  const teams = ctx.mode === "teams";
  const direct = ctx.mode === "direct" || ctx.mode === "diagnostics";
  const quests = ctx.mode === "quests" || teams;
  const env = quests ? "GEMINI_OVO_QUEST_SERVER" : "GEMINI_OVO_VERIFY_SERVER";
  const source = path.resolve(process.env[env]);
  const held = ctx.mode === "held";
  const wrappers = ctx.mode === "wrappers";
  const remote = ctx.mode === "remote";
  const scanner = ["mcjtylib-1.20-8.0.7.jar", "rftoolsbase-1.20-5.0.6.jar", "rftoolsstorage-1.20-5.0.3.jar"];
  const required = remote ? scanner : wrappers ? [
    ...scanner, "pipez-forge-1.20.1-1.2.26.jar", "rftoolspower-1.20-6.0.2.jar",
    "sophisticatedcore-1.20.1-1.3.21.1676.jar", "sophisticatedstorage-1.20.1-1.4.37.1645.jar"
  ] : quests ? dependencies : ctx.mode === "tap" ?
    ["functionalstorage-1.20.1-1.2.13.jar", "titanium-1.20.1-3.8.34.jar"] : ctx.mode === "slots" ? ["ironfurnaces-1.20.1-4.1.8.jar"] : held ?
    ["Cucumber-1.20.1-7.0.16.jar", "MysticalAgriculture-1.20.1-7.0.23.jar"] : [];
  const witness = remote ? "Probe125" : wrappers ? "Probe117" : ctx.mode === "controls" ? "Probe123" : ctx.mode === "supply" ? "Probe107" : teams ? "Probe112" : quests ? "Probe88" : ctx.mode === "slots" ? "Probe106" : "Probe103";
  const prefix = witness.toUpperCase() + "=";
  const build = version("minecraft_version") + "-" + version("forge_version");
  const argsFile = "libraries/net/minecraftforge/forge/" + build + "/" + (win ? "win" : "unix") + "_args.txt";
  const jar = [version("mod_id"), version("minecraft_version"), version("mod_version")].join("-") + ".jar";
  const release = await readFile(path.join(root, "build", "libs", jar)).catch(() => {
    throw Error("Build the release JAR with node tools/check.mjs first");
  });
  for (const file of [argsFile, ...required.map(name => "mods/" + name)]) {
    await access(path.join(source, file)).catch(() => { throw Error("Missing " + env + "/" + file); });
  }
  check(true, "one packaged build for verification", {
    sha256: createHash("sha256").update(release).digest("hex"), dependencies: required,
    onlineAgent: "unmeasured", clientView: "unmeasured", hostUsage: "unmeasured"
  });

  const owner = JSON.parse(await readFile(path.join(dir, "home", "binding.json"))).owner_uuid;
  const base = path.join(dir, "book");
  let plainSchema;
  async function run(name, journey, setup) {
    const plain = name === "plain" || !quests;
    const teamsOnly = name === "teams";
    const folder = path.join(dir, name);
    const home = path.join(folder, "home");
    const mods = path.join(folder, "mods");
    const libs = path.join(folder, "libraries");
    await mkdir(home, { recursive: true });
    await copyFile(path.join(dir, "home", "binding.json"), path.join(home, "binding.json"));
    await copyFile(path.join(dir, "eula.txt"), path.join(folder, "eula.txt"));
    await writeFile(path.join(folder, "server.properties"), (await readFile(path.join(dir, "server.properties"), "utf8")) +
      'online-mode=false\nenforce-secure-profile=false\n' +
      'generator-settings={"layers":[{"block":"minecraft:bedrock","height":1},{"block":"minecraft:dirt","height":2},{"block":"minecraft:grass_block","height":1}],"biome":"minecraft:plains"}\n');
    await symlink(path.join(source, "libraries"), libs, "junction");
    let last;
    const results = [];
    let position;
    async function probe(op = "inspect") {
      consoleCmd(witness.toLowerCase() + " " + op);
      for (let i = 0; i < 200; i++) {
        if (results.length) {
          const result = JSON.parse(results.shift());
          if (result.error) throw Error("Fixture failed on " + op + " " + result.error);
          return result;
        }
        await sleep(50);
      }
      throw Error("Fixture timeout on " + op);
    }
    async function launch() {
      await rm(path.join(home, "runtime-endpoint.json"), { force: true });
      const now = await open(folder, () => {
        const child = spawn(jdk("java"), [
          ...(direct ? [] : ["-D" + witness.toLowerCase() + ".owner=" + owner, "-Xlog:class+load=info:file=classes.log",
            "-Dgeminiovo.diagnostics=true"]),
          "-Xmx2G", "-Xms512m", "-Dfile.encoding=UTF-8",
          "-Dgeminiovo.mcp.port=0", "-Dgeminiovo.home=" + home,
          "@" + argsFile, "nogui"
        ], { cwd: folder, windowsHide: true, detached: !win, env: direct ?
          { PATH: path.dirname(jdk("java")), SystemRoot: process.env.SystemRoot, TEMP: folder, TMP: folder } :
          { ...process.env, GEMINI_OVO_FORGE_HOME: home } });
        createInterface({ input: child.stdout }).on("line", line => {
          if (direct) {
            const data = line.match(/entity data: \[([-.\d]+)d, ([-.\d]+)d, ([-.\d]+)d\]/);
            if (data) position = data.slice(1).map(Number);
          }
          if (line.includes(prefix)) results.push(line.split(prefix)[1].trim());
        });
        return child;
      }, !!last);
      if (last) check(now.world === last.world && now.instance !== last.instance, "reopened the same FTB save in a new process");
      const flags = { ...ctx, dir: folder, home, probe, plain, launch, definitions: now.definitions };
      const schema = Buffer.byteLength(JSON.stringify({ tools: now.definitions }));
      if (plain) plainSchema = schema;
      if (folder === base) check(schema > plainSchema, "first tool definitions in UTF-8",
        { plainBytes: plainSchema, installedBytes: schema, addedBytes: schema - plainSchema });
      if (!last && !teams) await beforeJoin(flags);
      last = now;
      await call("companion_join");
      const status = await call("companion_status");
      check(status.companion_present && status.alive && status.position, name + " joined");
      return flags;
    }
    try {
      if (plain || folder === base || teamsOnly) {
        await mkdir(mods);
        if (!plain) {
          for (const file of teamsOnly ? dependencies.slice(0, 3) : dependencies)
            await copyFile(path.join(source, "mods", file), path.join(mods, file));
          if (!teamsOnly) await cp(path.join(fixture, "book"), path.join(folder, "config/ftbquests/quests"), { recursive: true });
          await compileWitness(folder, argsFile, version, teams ? path.join(fixture, "teams") : fixture, witness);
        } else if (!quests && !direct) {
          if (name === "modded") {
            for (const file of required) await copyFile(path.join(source, "mods", file), path.join(mods, file));
          }
          const probes = remote ? "../owner/remote/" : wrappers ? "../owner/wrappers/" : ctx.mode === "controls" ? "../owner/controls/" : ctx.mode === "supply" ? "../owner/supply/" : ctx.mode === "slots" ? "../owner/slots/" : "../owner/";
          await compileWitness(folder, argsFile, version, fileURLToPath(new URL(probes, import.meta.url)), witness,
            remote ? path.join(root, "build", "libs", jar) : undefined);
        }
        await writeFile(path.join(mods, jar), release);
      } else {
        for (const file of ["mods", "config/ftbquests/quests", "world"])
          await cp(path.join(base, file), path.join(folder, file), { recursive: true });
      }
      if (setup) await setup(folder);
      const flags = await launch();
      await journey(flags);
      if (ctx.mode === "direct") {
        const { x, y, z } = (await call("companion_status")).position;
        consoleCmd("data get entity @a[limit=1] Pos");
        for (let i = 0; !position && i < 100; i++) await sleep(50);
        check(position?.every((v, i) => Math.floor(v) === [x, y, z][i]),
          "vanilla player coordinates match the completed move");
      }
    } finally {
      try { await close(); } finally { await unlink(libs); }
    }
    if (direct) {
      check((await readdir(mods)).join() === jar && (await readdir(home)).sort().join() === "binding.json,mcp-token",
        "only the release JAR and durable local pairing remain");
      return;
    }
    const log = await readFile(path.join(folder, "classes.log"), "utf8");
    check(log.includes("geminiovo.quest.QuestBook ") && /dev\.ftb\.mods\.ftbquests\./.test(log) === (!plain && !teamsOnly),
      name + " FTB class loading matches the installation");
  }

  if (ctx.mode === "diagnostics") return run("plain", async ({ switchSession }) => {
    const count = async () => (await call("companion_status", { include_metrics: true })).metrics.timing.forge_tick?.count ?? 0;
    check(await count() === 0, "ordinary controller has no timing samples");
    await switchSession("readonly-client", true);
    await sleep(300);
    check((await call("companion_status")).read_only && await count() === 0, "read-only clients do not enable diagnostics");
    await switchSession("geminiovo-telemetry-recorder");
    for (let i = 0; i < 40 && await count() < 3; i++) await sleep(100);
    check(await count() >= 3, "a connected development recorder can sample server ticks");
    await switchSession("local-client");
    await sleep(300);
    const end = await count();
    await sleep(500);
    check(await count() === end, "releasing the recorder stops sampling");
  });
  if (direct) return run("plain", async flags => {
    const status = () => call("companion_status", { include_metrics: true });
    const before = await status();
    const entries = (await call("observe", { scope: "actions", query: "move_to", detail: "full" })).actions.actions;
    check(entries.length === 1 && entries[0].type === "move_to" && entries[0].required_params.includes("pos") &&
      !/ftbteams|accept_team_invite|invitation_id/i.test(JSON.stringify(flags.definitions)),
      "a direct controller can discover movement parameters without optional team dependencies");
    await smoke(flags);
    const wait = await call("plan_submit", { request_id: "direct-stop", steps: [{ id: "pause", type: "wait", ticks: 200 }] });
    await call("stop");
    const stopped = await call("plan_query", { job_id: wait.job_id, detail: "summary" });
    const after = await status();
    check(stopped.status === "stopped" && !after.active_job_id && !after.stopped, "direct stop cancels the original job");
    check((await readdir(flags.home)).sort().join() === "binding.json,mcp-token,runtime-endpoint.json",
      "active local pairing writes no diagnostic files");
    check([before, after].every(({ metrics: m }) => Object.keys(m.timing).length === 0 && m.tick_median_ms === null &&
      m.tick_p95_ms === null && m.max_main_thread_stall_ms === null && !Object.keys(m.last_join_us).length &&
      m.stop_latency_ms === null && m.token_input === "unmeasured" && m.host_cost_usd === "unmeasured"),
      "ordinary play and explicit status reads do not start diagnostic sampling");
    check([before, after].every(({ metrics: m }) => m.memory_used_mb === null && m.loaded_chunks_count === null),
      "ordinary status reads avoid heap and loaded chunk sampling");
  });
  if (teams) {
    const { verifyTeams } = await import("./teams.mjs");
    await run("teams", verifyTeams);
    await run("plain", verifyTeams);
    return run("book", flags => verifyTeams(flags, true));
  }
  if (ctx.mode === "space") {
    const { verifySpace } = await import("../verify-space.mjs");
    return run("plain", verifySpace);
  }
  if (ctx.mode === "supply") {
    const { verifySupply } = await import("../owner/supply.mjs");
    const { verifyBriefFeedback } = await import("../owner/brief.mjs");
    return run("plain", async flags => {
      await verifySupply(flags);
      await verifyBriefFeedback(flags);
    });
  }
  if (remote) {
    const { verifyRemote } = await import("../owner/remote.mjs");
    const { verifyUnboundReader } = await import("../owner/unbound-reader.mjs");
    return run("modded", async flags => {
      await verifyRemote(flags);
      await verifyUnboundReader(flags);
    });
  }
  if (wrappers) {
    const { verifyWrappers } = await import("../owner/wrappers.mjs");
    const { verifyOpening } = await import("../owner/opening.mjs");
    return run("modded", async flags => {
      await verifyWrappers(flags);
      await verifyOpening(flags);
    });
  }
  if (ctx.mode === "controls") {
    const { verifyControls } = await import("../owner/controls.mjs");
    return run("plain", verifyControls);
  }
  if (ctx.mode === "slots") {
    const { verifySafeClicks } = await import("../owner/safe-clicks.mjs");
    const { verifySmelt } = await import("../owner/smelt.mjs");
    const { verifyDirected } = await import("../owner/directed.mjs");
    const { verifySlots } = await import("../owner/slots.mjs");
    const { verifyExact } = await import("../owner/exact.mjs");
    const { verifySettlement } = await import("../owner/settlement.mjs");
    const { verifyCells } = await import("../owner/cells.mjs");
    return run("modded", async flags => {
      await verifySafeClicks(flags);
      await verifySmelt(flags);
      await verifySettlement(flags);
      await verifyDirected(flags);
      await verifyExact(flags);
      await verifyCells(flags);
      await verifySlots(flags);
    });
  }
  if (ctx.mode === "tap") {
    const { verifyTap, verifyTapAreas } = await import("../owner/tap.mjs");
    await run("plain", verifyTap);
    return run("modded", verifyTapAreas);
  }
  if (held) {
    const { verifyHeld, verifyModded } = await import("../owner/held.mjs");
    await run("plain", verifyHeld);
    return run("modded", verifyModded);
  }
  if (ctx.mode === "owner") {
    const { verifyOwner } = await import("../owner/verify.mjs");
    const { verifyEventReader } = await import("../verify-cursor.mjs");
    return run("plain", async flags => {
      const { verifyLocalDecisions } = await import("../owner/local-decision.mjs");
      await verifyLocalDecisions(flags);
      await verifyOwner(flags);
      const { verifyIdlePickup } = await import("../owner/idle-pickup.mjs");
      await verifyIdlePickup(flags);
      const { verifyWaitBudget } = await import("../owner/wait-budget.mjs");
      await verifyWaitBudget(flags);
      await verifyEventReader(flags);
    });
  }
  await run("plain", plainJourney);
  await run("book", smoke);
  await run("facts", bookJourney);
  for (const mode of ["full", "focused"]) await run(mode, ctx => measureSession(ctx, mode), alternateBook);
  await run("initiative", async flags => {
    await initiative(flags);
    await verifyRevocation(flags);
  });
  const { continuity } = await import("./continuity.mjs");
  await run("continuity", continuity);
}

const mentionsBook = value => /ftbquests|\bquest[s_]|任务书/i.test(JSON.stringify(value));
async function beforeJoin({ definitions, plain, call, rpc, check }) {
  const scopes = definitions.find(t => t.name === "observe").inputSchema.properties.scope.enum;
  check(scopes.includes("quests") === !plain, "quest scope follows the installation");
  if (plain) {
    const r = await rpc("tools/call", { name: "observe", arguments: { scope: "quests" } });
    check(!mentionsBook(definitions) && JSON.parse(r.content[0].text).error_code === "INVALID_PARAMS",
      "no quest guidance, a forced quest request is rejected");
  } else {
    check((await call("observe", { scope: "quests" })).quests.status === "not_ready",
      "an absent player is not an empty book");
  }
}

async function smoke({ call, check }) {
  const inventory = await call("observe", { scope: "inventory" });
  check(!mentionsBook(inventory), "ordinary observations stay independent of the book");
  const origin = (await call("companion_status")).position;
  const dest = { ...origin, x: origin.x + 3 };
  const result = await call("plan_submit", { request_id: "smoke", goal: "walk then turn", wait_s: 12,
    budget: { max_ticks: 200, max_steps: 2, break_budget: 0, place_budget: 0 },
    steps: [{ id: "go", type: "move_to", pos: dest, range: 0.6 }, { id: "turn", type: "look_at", pos: origin }] });
  const query = await call("plan_query", { request_id: "smoke", detail: "summary" });
  const now = await call("companion_status");
  check(result.status === "completed" && query.status === "completed" && query.completed_steps === 2 &&
    now.position.x === dest.x && now.position.z === dest.z, "ordinary plans still move and turn", { steps: 2 });
}

async function plainJourney(ctx) {
  const { call, check, consoleCmd } = ctx;
  const idle = (after, wait_s = 4) => call("get_events", { after, wait_s, wait_mode: "initiative", compact: true });
  const scene = r => r.events.findLast(e => e.type === "idle_scene");
  const status = async () => call("companion_status", { include_metrics: true });
  const before = await status();
  const first = await idle((await call("get_events")).cursor);
  const quiet = await idle(first.cursor, 2);
  const waiting = idle(quiet.cursor);
  const { x, y, z } = before.position;
  consoleCmd("summon minecraft:item " + [x + 6.5, y + 0.2, z + 0.5].join(" ") +
    ' {Item:{id:"minecraft:clay_ball",Count:4b},PickupDelay:0s}');
  const change = await waiting;
  const after = await status();
  check(scene(first)?.scene_id && !quiet.events.length && !quiet.brief_state &&
    scene(change)?.drops?.["minecraft:clay_ball"] === 4 && !mentionsBook([before, first, quiet, change, after]) &&
    after.metrics.timing.observe?.count === before.metrics.timing.observe?.count,
    "plain idle waits stay quiet until a real change, with no observations");
  await smoke(ctx);
}
