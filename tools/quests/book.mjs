import { isDeepStrictEqual as same } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { compare } from "./compare.mjs";

export const id = n => n.padStart(16, "0");
const chapter = player => player.chapters[id("A000")];
const logs = player => chapter(player)[id("A100")];
const rock = player => chapter(player)[id("A200")];

export async function until(read, predicate, label) {
  for (let attempt = 0; attempt < 80; attempt++) {
    const current = await read();
    if (predicate(current)) return current;
    await sleep(75);
  }
  throw Error(label);
}

export function visible(body) {
  if (/000000000000(A40[01]|C000|C10[01]|A115)|Secret sibling|Spoiler quest|Spoiler chapter|Do not show me|Hidden text/.test(JSON.stringify(body)))
    throw Error("A hidden quest, reward, relationship or description was exposed");
  return body;
}

export async function bookJourney(ctx) {
  const { dir, probe, call, consoleCmd, check } = ctx;
  await compare(ctx);
  const observe = async args => visible(await call("observe", { scope: "quests", compact: true, ...args }));
  const nodes = async args => (await observe({ kind: "nodes", ...args })).quests;
  const detail = async key => (await nodes({ quest_id: id(key), detail: "full" })).nodes[0];
  const chapters = async (args = {}) => (await observe({ kind: "chapters", ...args })).quests;
  const delta = snapshot => observe({ kind: "chapters", want_delta: true, base_id: snapshot?.snapshot_id });
  async function counts(phase) {
    const before = await probe();
    const page = await chapters();
    const expected = Object.entries(before.self.chapters).map(([id, quests]) => {
      const all = Object.values(quests);
      return { id, completed: all.filter(q => q.completed).length,
        in_progress: all.filter(q => !q.completed && q.started).length,
        not_started: all.filter(q => !q.completed && !q.started).length };
    });
    const actual = page.chapters.map(({ id, completed, in_progress, not_started }) => ({ id, completed, in_progress, not_started }));
    check(page.status === "ready" && !page.truncated && same(actual, expected) && same(await probe(), before),
      "visible chapter totals agree with FTB and reads are inert " + phase, { chapters: expected.length });
  }

  const solo = await probe();
  const page = await chapters({ limit: 1 });
  const next = await chapters({ limit: 1, offset: page.next_offset });
  check(!solo.same && !solo.self.party && Object.keys(solo.self.chapters).length === 2 &&
    !solo.self.chapters[id("C000")] && !chapter(solo.self)[id("A400")] &&
    page.truncated && page.next_offset === 1 && page.chapters[0].title === "Fieldwork" &&
    !next.truncated && next.chapters[0].title === "Alternate route", "two visible chapters, hidden sibling and hidden chapter");
  const first = await nodes({ query: "Branch", limit: 1 });
  const second = await nodes({ query: "Branch", limit: 1, offset: first.next_offset });
  check(first.nodes[0].quest_id === id("A200") && first.next_offset === 1 && second.nodes[0].quest_id === id("B100") &&
    !(await nodes({ query: "Secret" })).nodes.length &&
    same(await nodes({ quest_id: id("A400") }), await nodes({ quest_id: id("FFFF") })),
    "same-title paging and indistinguishable hidden and missing IDs");
  let checked = 0;
  for (const [chapter_id, expected] of Object.entries(solo.self.chapters)) {
    const page = await nodes({ chapter_id, limit: 16 });
    if (page.truncated || !same(page.nodes.map(n => n.quest_id), Object.keys(expected))) throw Error("Visible index mismatch");
    for (const n of page.nodes) {
      const row = await detail(n.quest_id);
      const ref = expected[n.quest_id];
      if (n.chapter_id !== chapter_id || n.tasks || n.completed !== ref.completed || n.dependencies_met !== ref.deps ||
          n.can_progress !== (ref.canStart && !ref.completed) || (row.tasks ?? []).some(t => t.progress !== ref[t.task_id]))
        throw Error("Summary or task progress differs from the player's book");
      checked++;
    }
  }
  check(checked === 11 && same(await probe(), solo), "every visible summary and detailed counter matches FTB", { checked });
  const combined = await detail("B300");
  const [tag, manual, kill] = combined.tasks;
  const hidden = await detail("B400");
  const sequence = await detail("B500");
  check((await detail("A100")).description.join(" ").includes("Replica text.") &&
    (await detail("A100")).tasks[0].item_id === "minecraft:oak_log" && (await detail("B100")).progression_mode === "flexible" &&
    combined.dependency_rule === "one_completed" && tag.tag === "minecraft:logs" && tag.alternatives.length > 1 &&
    manual.condition === "manual" && manual.optional && kill.entity_id === "minecraft:zombie" && kill.remaining === 3 &&
    hidden.details_hidden && !hidden.tasks && !hidden.title && !hidden.description &&
    sequence.title === "Stick" && sequence.description_status === "hidden" && sequence.sequential &&
    sequence.tasks.length === 1 && !sequence.description && (await detail("B800")).exclusive && (await detail("A200")).repeatable,
    "filters, manual, kill, hidden details, sequential and alternative requirements");

  async function rewards(key, stage) {
    const before = await probe();
    const row = await detail(key);
    const ref = chapter(before.self)[id(key)];
    const blocked = value => String(value).endsWith("blocked=true");
    const expected = Object.keys(ref).filter(k => /^(player|team) /.test(ref[k]) && !blocked(ref[k]) && k !== id("A115"));
    const tracked = before.self.has_data ? JSON.parse(before.self.pins).includes(id(key)) : "unknown";
    check(row.completed === ref.completed && row.tracking.self === tracked && (row.cooldown_ms > 0) === ref.cooldown &&
      (row.rewards_blocked ?? false) === Object.values(ref).some(blocked) &&
      same(row.rewards.map(r => r.reward_id), expected) && row.rewards.every(r => {
        const [scope, claim] = ref[r.reward_id].split(" ");
        const state = claim === "CLAIMED" ? "claimed" : claim === "CAN_CLAIM" && !before.self.locked ? "claimable" : "restricted";
        return r.scope === (scope === "team" ? "team" : "self") && r.state === state &&
          r.auto_claim === (r.reward_id === id("A114") ? "enabled" : "disabled") &&
          (r.reward_id !== id("A111") || r.item_id === "minecraft:emerald") &&
          (r.reward_id !== id("A113") || r.type === "ftbquests:choice");
      }) && same(await probe(), before), "read-only reward and tracker cross-check " + stage,
      { checked: expected.length, cooldown: ref.cooldown });
    return row;
  }

  await counts("solo");
  await rewards("A100", "solo");
  const initial = await delta();
  const other = await observe({ kind: "chapters", dimension: "minecraft:the_nether", want_delta: true });
  check(other.quests.status === "not_ready" && (await delta(initial)).mode === "unchanged",
    "unavailable dimension leaves the original baseline intact");
  const duo = await probe("team");
  const joined = await delta(initial);
  check(duo.same && joined.mode === "full", "joining a team invalidates the solo baseline");
  await counts("team");
  const pins = await probe("pins");
  const tracked = await chapters();
  check(pins.self.pins === JSON.stringify([id("A200")]) && pins.host.pins === JSON.stringify([id("A100")]) &&
    same(tracked.chapters[0].tracked, { self: [id("A200")] }) && !JSON.stringify(tracked).includes(id("A100")) &&
    same(await probe(), pins), "party members have different pins and the other player's pins stay private");
  await rewards("A100", "party");
  await rewards("A200", "tracked");

  const give = async (item, count, ready) => {
    consoleCmd("give TestHost minecraft:" + item + " " + count);
    return until(probe, ready, "Teammate progress did not settle");
  };
  const branch = p => p.self.chapters[id("B000")];
  await give("dirt", 4, p => branch(p)[id("B100")][id("B101")] === 4);
  const flex = await detail("B100");
  await give("stick", 1, p => branch(p)[id("B500")][id("B501")] === 1);
  const sequential = await detail("B500");
  await give("stone", 1, p => branch(p)[id("B600")].completed);
  await give("sand", 1, p => branch(p)[id("B700")].completed);
  const excluded = await detail("B800");
  check(!flex.completed && flex.tasks[0].remaining === 0 && sequential.tasks.length === 2 &&
    (!excluded || (excluded.excluded && !excluded.can_progress)), "early progress, sequential reveal and mutually exclusive branches");

  const baseline = await delta();
  const steady = await delta(baseline);
  consoleCmd("ftbquests reload");
  const reloaded = await until(() => delta(steady), r => r.mode === "full", "Reload reused an old baseline");
  const after = await give("oak_log", 2, p => logs(p.self).completed);
  const changed = await delta(reloaded);
  const expectedPatch = (await chapters()).chapters.filter(row =>
    !reloaded.quests.chapters.some(previous => same(previous, row)));
  check(steady.mode === "unchanged" && changed.mode === "delta" &&
    expectedPatch.length > 0 && same(changed.deltas.quests.chapters_delta.set, expectedPatch) &&
    logs(after.self)[id("A101")] === 2 &&
    after.host.pins === "[]" && after.self.pins === pins.self.pins && same(after.self.bag, {}) &&
    (await detail("B300")).dependencies_met, "reload resets, then teammate progress patches the affected chapters",
    { changedChapters: changed.deltas.quests.chapters_delta.set.length });
  await counts("teammate completion");
  await rewards("A100", "completed");
  const blocked = await probe("block");
  await rewards("A100", "blocked");
  check(logs(blocked.self)[id("A111")] === "player CAN_CLAIM blocked=true", "real reward block is active");
  await probe("allow");
  const claimed = await probe("claim");
  await rewards("A100", "claimed by teammate");
  check(logs(claimed.self)[id("A111")] === "player CAN_CLAIM blocked=false" &&
    logs(claimed.self)[id("A112")] === "team CLAIMED blocked=false" &&
    logs(claimed.host)[id("A111")] === "player CLAIMED blocked=false" &&
    same(Object.values(claimed.host.bag).sort(), [...Object.values(after.host.bag), "emerald*1", "gold_ingot*1"].sort()) &&
    same(claimed.self.bag, {}), "team and individual claims have different beneficiaries");
  await probe("lock");
  check(!(await rewards("A200", "team locked")).can_progress, "locked team cannot progress");
  await probe("unlock");
  const choice = await probe("choice");
  check(logs(choice.self)[id("A113")].startsWith("player CLAIMED") && same(Object.values(choice.self.bag), ["iron_ingot*1"]),
    "external choice recorded independently of the MCP read");
  await rewards("A100", "choice");
  await give("cobblestone", 3, p => rock(p.self).completed);
  await rewards("A200", "repeatable");
  await probe("repeat");
  check((await rewards("A200", "repeat cooldown")).cooldown_ms > 0, "repeat reward starts a cooldown");
  const old = await delta();
  const left = await probe("leave");
  check(!left.same && (await delta(old)).mode === "full", "leaving a party replaces the previous team's view");
  await counts("leave");
  await rewards("A100", "solo again");

  const file = path.join(dir, "config/ftbquests/quests/chapters/branch.snbt");
  await writeFile(file, (await readFile(file, "utf8")).replace(id("B200"), id("B222")));
  consoleCmd("ftbquests reload");
  await until(probe, p => branch(p)[id("B222")], "Changed graph did not load");
  check(!(await detail("B200")) && (await detail("B222")).optional, "a replacement definition removes the old ID");
  await counts("reload");
}
