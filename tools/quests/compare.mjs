// Repeatable decision rounds, deliberately independent of network latency and game tick rate.
export async function replay(strategy, { disturb, read }) {
  let previous = await read();
  const delays = [];
  let changedAt;
  for (let round = 1; round <= 32; round++) {
    const change = round % 8 === 3;
    if (change) {
      changedAt = round;
      delays.push(null);
    }
    await disturb(round, change ? round % 16 === 3 : undefined);
    const notices = ["unrelated"];
    if (change && round !== 11) notices.push("target", "target");
    const alerted = strategy !== "review" && notices.includes("target");
    const due = strategy === "review" ? round % 4 === 0 : strategy === "hybrid" && round % 8 === 0;
    if (!alerted && !due) continue;
    const next = await read();
    if (previous !== next) delays[delays.length - 1] = round - changedAt;
    previous = next;
  }
  return { delays };
}

// Run against the dedicated fixture after companion_join with an idle companion.
// Only its synthetic team's lock is toggled and restored. No quest or reward is advanced.
export async function compare({ call, probe, check }) {
  const bytes = value => Buffer.byteLength(JSON.stringify(value));
  const timing = async () => (await call("companion_status", { include_metrics: true }))
    .metrics.timing.observe ?? { count: 0, total_ms: 0 };
  const start = await probe();

  async function measure(label, args, run) {
    const before = await timing();
    let calls = 0, requestBytes = 0, responseBytes = 0;
    async function read(base) {
      const request = { scope: "quests", compact: true, ...args, ...(base ? { base_id: base } : { want_delta: true }) };
      const response = await call("observe", request);
      calls++;
      requestBytes += bytes(request);
      responseBytes += bytes(response);
      if (!response.snapshot_id || (base && response.mode !== "full" && response.base_id !== base)) {
        throw Error("Unmatched quest snapshot");
      }
      return response;
    }
    const result = await run(read);
    const after = await timing();
    // Count the direct MCP client separately from the two timing probes. No model or plugin bridge here.
    check(after.count - before.count === calls, label, { ...result, directObserveHttp: calls,
      timingHttp: 2, bridgeHttp: 0, requestBytes, responseBytes,
      mainThreadMs: Number((after.total_ms - before.total_ms).toFixed(3)) });
  }

  const page = { kind: "chapters" };
  let held;
  await measure("first chapter page", page, async read => {
    const response = await read();
    const chapters = response.quests.chapters;
    if (response.mode !== "full" || response.inventory || !chapters.length || chapters.length > 8) {
      throw Error("Expected a bounded chapter page");
    }
    held = response.snapshot_id;
    return { visibleChapters: chapters.length };
  });
  await measure("unchanged chapter pages", page, async read => {
    for (let i = 0; i < 4; i++) {
      const response = await read(held);
      if (response.mode !== "unchanged" || response.quests) throw Error("Unchanged page was retransmitted");
      held = response.snapshot_id;
    }
  });

  try {
    const unlocked = start.self.locked ? await probe("unlock") : start;
    const entry = Object.values(unlocked.self.chapters).flatMap(ch => Object.entries(ch))
      .find(([, row]) => row.canStart && !row.completed);
    check(Boolean(entry), "benchmark has a visible startable target");
    const args = { kind: "nodes", quest_id: entry[0] };
    for (const strategy of ["notification", "review", "hybrid"]) {
      await measure("target strategy " + strategy, args, async read => {
        let base, previous, locked = false;
        const { delays } = await replay(strategy, {
          async disturb(round, next) {
            if (next == null) return;
            locked = (await probe(next ? "lock" : "unlock")).self.locked;
            if (locked !== next) throw Error("Failed to set fixture lock");
          },
          async read() {
            const response = await read(base);
            base = response.snapshot_id;
            if (response.mode === "full") previous = response.quests.nodes[0]?.can_progress;
            else if (response.mode !== "unchanged") throw Error("Lock change reused an old permission scope");
            if (previous !== !locked) throw Error("Eligibility disagrees with live team lock");
            return !previous;
          }
        });
        const missed = delays.filter(value => value === null).length;
        if (strategy !== "notification" && missed) throw Error("Bounded review missed a change");
        return { delayRounds: delays, missed, fixtureChanges: 4 };
      });
    }
  } finally {
    if ((await probe()).self.locked !== start.self.locked) await probe(start.self.locked ? "lock" : "unlock");
  }
}
