import { readFile, writeFile } from "node:fs/promises";
import { isDeepStrictEqual as same } from "node:util";
import path from "node:path";
import { withBridge } from "../verify-feedback.mjs";
import { id, until, visible } from "./book.mjs";
import { questCost } from "./cost.mjs";

// Both strategies receive the very same second book. The unlocked goal accepts any plank.
export async function alternateBook(folder) {
  const file = path.join(folder, "config/ftbquests/quests/chapters/branch.snbt");
  const graph = (await readFile(file, "utf8"))
    .replace("optional: true", 'dependencies: ["000000000000A100"]')
    .replace('item: "minecraft:apple"', 'item: { id: "itemfilters:tag", Count: 1b, tag: { value: "minecraft:planks" } }, count: 2L');
  await writeFile(file, graph);
}

const challenges = [
  { phase: "cold", node: id("A100"), item: "minecraft:oak_log", z: 0 },
  { phase: "repeat", node: id("B200"), item: "minecraft:oak_planks", z: 3 }
];
const key = p => [p.x, p.y, p.z].join(" ");
const bytes = value => Buffer.byteLength(JSON.stringify(value));

export async function measureSession(ctx, strategy) {
  const { home, switchSession, definitions, consoleCmd, call, probe, check } = ctx;
  const guideBytes = async name => Buffer.byteLength((await readFile(
    new URL("../../plugin/skills/play-minecraft/" + name, import.meta.url), "utf8")).replaceAll("\r\n", "\n"));
  const commonBytes = await guideBytes("SKILL.md");
  const optionalBytes = await guideBytes("quests.md");
  const skillBytes = commonBytes + optionalBytes;
  check(true, strategy + " first guide sizes in UTF-8", { commonBytes, optionalBytes });
  const metrics = async () => (await call("companion_status", { include_metrics: true })).metrics;
  const cells = async positions => (await call("observe", { scope: "container", block_positions: positions }))
    .containers.map(c => c.access === "allowed" ? c.block_id : "unreadable");
  const samples = [];
  const start = { x: 0, y: -60, z: 0 };
  const fixtures = challenges.map(({ item, z }) => ({ item, positions: [2, 3].map(x => ({ ...start, x, z })) }));
  consoleCmd("gamerule doMobSpawning false");
  consoleCmd("tp @a 0.5 -60 0.5 -90 0");
  consoleCmd("item replace entity @a weapon.mainhand with minecraft:iron_axe");
  for (const { item, positions } of fixtures) {
    for (const p of positions) consoleCmd("setblock " + key(p) + " " + item);
    await until(() => cells(positions), row => same(row, [item, item]), "Supply blocks missing");
  }
  const initial = await probe();
  check(same((await call("companion_status")).position, start) && same(Object.values(initial.self.bag), ["iron_axe*1"]) &&
    Object.values(initial.self.chapters).flatMap(ch => Object.values(ch)).every(q => !q.completed && !q.started),
    strategy + " matched position, materials and empty progress on a copy of the same stopped save");

  await switchSession("geminiovo-telemetry-recorder");
  let pending;
  await withBridge(home, async bridge => {
    let cursor = 0;
    for (const [index, { phase, node, item }] of challenges.entries()) {
      const { positions } = fixtures[index];
      const sample = { goals: 1, completed: 0, tools: [], failedSubmissions: 0, corrections: 0, retries: 0,
        repeatedReads: 0, extraWaits: 0, questRows: 0, requestBytes: 0, replyBytes: 0,
        definitionsBytes: index ? 0 : bytes({ tools: definitions }) };
      pending = { strategy, phase, sample };
      const observed = new Set();
      async function tool(name, args) {
        sample.tools.push(name);
        if (name === "observe") {
          const scope = JSON.stringify(args);
          if (observed.has(scope)) sample.repeatedReads++;
          observed.add(scope);
        }
        const result = await bridge(name, { ...args, compact: true }, (sent, received) => {
          sample.requestBytes += sent;
          sample.replyBytes += received;
        });
        if (!result.ok) throw Error("Bridge refused a quest session tool");
        return visible(result);
      }
      async function readGoal() {
        const all = strategy === "full";
        const rows = [];
        let offset = 0;
        do {
          const request = { scope: "quests", kind: "nodes", detail: "full", ...(all ? { offset } : { quest_id: node }) };
          const { quests } = await tool("observe", request);
          if (quests.status !== "ready" || quests.truncated && !(quests.next_offset > offset)) throw Error("Incomplete book page");
          rows.push(...quests.nodes);
          sample.questRows += quests.nodes.length;
          offset = quests.next_offset;
        } while (offset);
        if (all && new Set(rows.map(n => n.quest_id)).size !== 11) throw Error("Expected the whole visible book");
        return rows.find(n => n.quest_id === node);
      }

      const before = await metrics();
      const startMs = performance.now();
      const idle = await tool("get_events", { wait_mode: "initiative", wait_s: 4, after: cursor });
      const offer = idle.events.findLast(e => e.type === "idle_scene")?.quests;
      sample.offerBytes = offer ? bytes(offer) : 0;
      sample.candidateCount = offer?.candidates.length ?? 0;
      check(offer?.candidates.some(q => q.quest_id === node) && sample.candidateCount <= 4,
        strategy + " " + phase + " actual idle offer includes the authorized target",
        { candidateCount: sample.candidateCount, offerBytes: sample.offerBytes, replyBytes: sample.replyBytes });
      cursor = idle.cursor;
      const goal = await readGoal();
      const task = goal?.tasks?.[0];
      const supply = await tool("observe", { scope: "blocks", block_pos: positions[0], radius: 2, vertical_radius: 1,
        item_filter: item, limit: 8 });
      const targets = supply.blocks.blocks.map(b => b.pos).sort((a, b) => a.x - b.x);
      check(goal?.can_progress && !goal.completed && task?.remaining === 2 && !supply.blocks.truncated &&
        same(targets, positions) && (index ? task.condition === "any_of" && task.tag === "minecraft:planks" &&
          task.alternatives.includes(item) && goal.dependencies.some(d => d.quest_id === challenges[0].node && d.completed)
          : task.item_id === item), phase + " eligible requirement and actual reachable supplies agree");

      const plans = [
        { steps: targets.map((pos, n) => ({ id: "cut" + n, type: "break_block", pos, auto_approach: true })) },
        { objective: { inventory: { [item]: 2 }, pickup_radius: 8 } }
      ];
      const jobs = [];
      for (const [i, plan] of plans.entries()) {
        const budget = { break_budget: i ? 0 : 2, place_budget: 0, max_steps: 8, max_ticks: 240 };
        const reply = await tool("plan_submit", { request_id: phase + "-" + i, after: cursor, wait_s: 14,
          watch_items: [item], budget, ...plan });
        cursor = reply.cursor;
        const job = reply.brief_state?.job;
        if (reply.wait_interrupted || job?.status !== "completed") sample.failedSubmissions++;
        check(!sample.failedSubmissions && job.job_id && (!i || reply.brief_state.inventory_counts[item] === 2),
          phase + (i ? " collected exactly the requested stock" : " finished both breaks"));
        jobs.push(job.job_id);
      }
      let finished = await readGoal();
      for (let i = 0; !finished?.completed && i < 4; i++) {
        sample.extraWaits++;
        await ctx.sleep(250);
        finished = await readGoal();
      }
      sample.completionMs = Math.round(performance.now() - startMs);
      const after = await metrics();
      const delta = name => after[name] - before[name];
      const stage = name => {
        const end = after.timing[name];
        const begin = before.timing[name];
        return { count: (end?.count ?? 0) - (begin?.count ?? 0),
          ms: Number(((end?.total_ms ?? 0) - (begin?.total_ms ?? 0)).toFixed(3)) };
      };
      Object.assign(sample, { http: delta("controller_http_requests"), split: delta("split_wait_http_calls"),
        samplingCalls: delta("recorder_mcp_calls"), searches: after.navigation.searches - before.navigation.searches,
        replans: after.navigation.replans - before.navigation.replans });
      const stages = { observe: stage("observe"), submit: stage("submit"), actionControl: stage("action_control"),
        forgeTick: stage("forge_tick") };
      Object.assign(sample, { observeMs: stages.observe.ms, submitMs: stages.submit.ms,
        actionControlMs: stages.actionControl.ms, ticks: stages.forgeTick.count });
      check(delta("mcp_roundtrips") === sample.tools.length && sample.http === sample.tools.length + sample.split &&
        stages.observe.count === sample.tools.filter(t => t === "observe").length && stages.submit.count === jobs.length,
        "real bridge and main-thread counters cover the same measured interval");

      // Independent checks run outside the measured window, with the read-only recorder session.
      const ledger = [];
      for (const job_id of jobs) ledger.push(await call("plan_query", { job_id, detail: "full" }));
      const ops = ledger.flatMap(job => job.receipt.operations).filter(op => op.kind === "break_block");
      const witness = (await probe()).self;
      const actual = witness.chapters[goal.chapter_id][node];
      const stock = Object.values(witness.bag).sort();
      const expected = ["iron_axe*1", "oak_log*2", ...(index ? ["oak_planks*2"] : [])].sort();
      check(ledger.every(job => job.status === "completed" && job.remaining_break_budget === 0 && job.remaining_place_budget === 0) &&
        ops.length === 2 && ops.every(op => op.effects === "confirmed") && same(await cells(positions), ["minecraft:air", "minecraft:air"]) &&
        same(stock, expected) && finished?.completed && actual.completed && actual[task.task_id] === 2 &&
        finished.tasks[0].progress === actual[task.task_id], phase + " FTB, inventory, world and actual charges agree",
        { breaks: ops.length, places: 0, collected: actual[task.task_id], interventions: 0 });
      sample.completed++;
      Object.assign(sample, { breaks: ops.length, places: 0, collected: actual[task.task_id] });
      samples.push(sample);
      check(true, strategy + " " + phase + " session", { stages, ...questCost([sample], index ? 0 : skillBytes) });
      pending = undefined;
    }
  }).catch(error => {
    if (pending) ctx.failedSample(pending);
    throw error;
  });
  const report = questCost(samples, skillBytes);
  check(report.completed === 2, strategy + " whole session", report);
  return report;
}
