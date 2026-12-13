# GeminiOVO Live Playtest (`13759`) Root-Cause Analysis & Optimization Handoff

- **Written at**: `2026-12-13 20:11 +08:00`
- **Freshness warning**: Every claim, metric, file path, and repo/daemon state below was true at the timestamp above, **but may have moved on**. Before taking action, verify `git status`, current branch/HEAD, active daemon state, and whether `~/.gemini-ovo/metrics.json` has been overwritten by a newer playtest.

---

## 1. Handoff Objective

This handoff prepares a fresh AI agent to perform **deep root-cause analysis (RCA)** and design/implement **architectural fixes, optimizations, and regression tests** for issues observed during a 73.1-minute live Minecraft Java 1.20.1 LAN playtest (`13759`, `2026-12-13`), benchmarked against the previous recorded playtest (`4271`, `2026-12-08`, pure deep mining/smelting) and an earlier mixed-activity baseline (`6704`, `2026-12-07`, gathering + villa building + combat).

No repository files were edited by the previous session.

---

## 2. Repository & Runtime State (Verify First)

- **Workspace**: `d:\Workspace\01-项目\04-游戏Mod\我的世界\GeminiOVO`
- **Branch / HEAD**: `main` @ `0acee4b` (`fix(survival): add water buoyancy, dry-first mining, owner guard, and frontier roaming (#20)`). Prior major stability wave: `476be3d` (`feat(v1.0.0): release v1.0.0 with 4271 4-wave stability fixes (#17)`).
- **Pre-existing dirty working tree**: At handoff time, `git status --short` showed pre-existing uncommitted local modifications (docs, `AGENTS.md`, `package.json`, `plugin/`, `scripts/`, `src/bridge/guide.ts`, `src/bridge/stdio-mcp-bridge.ts`, `src/runner/playbooks/globals.d.ts`, `test/unit/mcp-guide-and-setup.test.js`, plus untracked `persona.md` and two tests). **Do not revert or clobber these** unless explicitly instructed by the user.
- **Daemon state**: Cleanly disconnected (`offline`, port `38471`).
- **Volatile telemetry warning**: `C:\Users\MECHREVO\.gemini-ovo\metrics.json` currently holds the `13759` snapshot (`collected_at: 2026-12-13T11:52:50.496Z`). If another playtest runs before archiving, `metrics.json` will be overwritten. Consider archiving it to `C:\Users\MECHREVO\.gemini-ovo\metrics-history\` before any live test.
- **Repo guardrails** (see `AGENTS.md` and `docs/README.md`):
  - World/inventory writes must be backed by inbound server packets; unconfirmed writes return `effects: "unknown"` and must never auto-replay.
  - Cross-layer/cancellation/receipt fixes require at least one regression test passing through real validation/wrapper layers (`validateCapabilityArgs`, `abortable`, `DaemonCore`, etc.), not pass-through mocks.
  - `src/` and `plugin/mcp_config.json` are high-risk; run `npm run ci` before completion and distinguish offline test results from live Minecraft Java 1.20.1 LAN verification.

---

## 3. Session Comparison Snapshot (`13759` vs `4271` vs `6704`)

Session `13759` covered mixed survival with `<bound-owner>`: wood/stone progression, mob hunting, sleeping, cave iron/coal mining + 3-furnace smelting, crafting/equipping iron armor, 9×9 terrain leveling, 7×7 cabin blueprint (`bp_1`) construction, and 67 owner chat turns.

| Dimension / Metric | `13759` (2026-12-13, current) | `4271` (2026-12-08, prev) | `6704` (2026-12-07, mixed ref) | Signal |
|---|---:|---:|---:|---|
| Duration | 73.10 min | 95.27 min | 80.40 min | Shorter run |
| Connection `epoch` / Deaths | 21 / **7 deaths** (1 per 10.4m) | 17 / 8 deaths (1 per 11.9m) | 16 / — | Higher death rate |
| MCP calls total | 467 (`say` 99, `stop` 27, `blueprint` 14) | 329 (`say` 19, `stop` 7) | 417 (`say` 55, `stop` 4) | `stop` ×3.9 |
| Est. MCP payload tokens | 128,514 (state delta saved **51.8%**) | 134,419 (saved 45.4%) | 395,458 (saved 53.5%) | Good vs `6704` |
| `stderr` generated / emitted chars | **63,013 / 15,597** | 25,188 / 845 | 56,058 / 8,099 | **×18.5 emitted** |
| Jobs: playbook / pipeline / **inline JS** | 58 / 31 / **64** (41.8% inline) | 50 / 61 / **0** | 28 / 58 / 30 | Zero-inline broken |
| Playbook step failure rate | **42 / 122 (34.4%)** | 47 / 242 (19.4%) | 39 / 152 (25.7%) | +15.0 pct worse |
| Inline JS step failure rate | 10 / 64 (15.6%) | 0 / 0 | 8 / 30 (26.7%) | Inline beat playbooks |
| Missions escalated | **11 / 58 (19.0%)** | 2 / 50 (4.0%) | 2 / 28 (7.1%) | **×4.75 worse** |
| Server write confirm rate | 88.7% (1030 / 1161) | 91.0% (1177 / 1294) | 95.6% (1388 / 1452) | Slight dip (`partial` up) |
| `true_unknown` / `fenced` / `missing_server_receipt` | 12 / **0** / **3** | 14 / 1 / 0 | 15 / 2 / 4 | 0 fences, 3 `held:tap` receipts missing |
| `search_ms` P50 / Avg / P95 | **694.9 ms** / 836.8 / 1668.1 | **2.73 ms** / 283.4 / 1604.9 | 1.11 ms / 97.6 / 5.01 | **×254 median regression** |
| `mc.move:safe:to` Avg / P95 | **3439.4 ms** / 8008.1 | 725.8 ms / 4608.5 | — | ×4.7 slower |
| `search_budget` (`plan_wall` / `trip_deadline`) | 92 (**73** / **10**) | 166 (48 / 5) | 17 (5 / 5) | `plan_wall` +52% |
| `nav.replan_trigger: forced_move_correction` | **130** | **2** | — | **×65 burst bug** |
| `mc.find:blocks` Avg / Max | **21.84 ms / 1825.5 ms** | 0.50 ms / 10.4 ms | — | ×43 slower avg |
| Reflex total / fail / **preempted** | 121 / 41 (33.9%) / **10** | 52 / 13 (25.0%) / 0 | 146 / 56 / 2 | Self-preemption appeared |
| Reflex `mc.move` (tier 10 escape) | **1 / 12 ok (8.3%)** | 8 / 14 ok (57.1%) | 60 / 109 | **Severe regression** |
| Reflex `mc.attack` (tier 30) | 47 / 80 ok (58.8%; 15 `BLOCKED`, 10 `preempted`) | 24 / 32 ok (75.0%) | 15 / 22 | Worse |
| `mc.window:quickMove` `empty_slot` | **21 / 24 blocked (87.5%)** | 0 | 0 | New |
| `owner_queries` / non-directive no-interrupt | 67 / **29/60 (48.3%)** (reply Max 55.0s) | 9 / 7/9 (77.8%) | 25 / 11/24 | Over-interrupting chat |
| `error_codes`: `BAD_ARGUMENT` | 5 | 4 | 4 | Recurring across runs |

---

## 4. Prioritized Problem Classes for RCA & Optimization

### P0-1: Underwater / Cave Lake Vital Escape Failure (`reflex tier=10 mc.move` 1/12 ok -> 3 Deaths)
- **Observed evidence**: 3 deaths occurred in underground water (`11:13:57 y=13.3`, `11:18:01 y=20.1`, `11:22:17 y=21.2`). Preceding trace events show `mc.move` tier 10 failing with `NO_PATH: Vital escape has not reached safety` (2×) and `TIMEOUT: Vital exit deadline expired` (4×). On deaths #5 and #6, trace also shows a lethal thrashing sequence: `revoke(reflex tier=10, stopped)` -> `acquire(job tier=50)` -> 170ms later `revoke(job tier=50, preempted)` + `kill(INTERRUPTED)` -> `acquire(reflex tier=10)` -> death ~2s later.
- **Starting code pointers**:
  - `src/body/v5/move-executor.ts:448-460` (`Vital escape has not reached safety`)
  - Commits `476be3d` (`test/unit/vital-aquatic-escape.test.js`) and `0acee4b` (`test/unit/water-buoyancy-and-exposure.test.js`) — verify why their fixes did not prevent these 3 cave-lake drownings.
- **RCA questions to resolve**:
  1. Why does `tier=10` escape time out or return `NO_PATH` in flooded caves with ceilings/overhangs? Does it lack a fallback to break overhead blocks for an air pocket or swim toward nearest surface/air column without full pathing?
  2. Why was `tier=50` foreground job granted the lease between failed `tier=10` vital escape attempts while still drowning (causing 1.2s–1.6s wasted revoke/kill latency right before death)?

### P0-2: Combat Reflex Self-Preemption & Eating Interruption (4 Combat Deaths)
- **Observed evidence**: 4 deaths (`10:49:37`, `10:53:10`, `10:54:16`, `11:51:57`) occurred with `deathCause: paused_by_reflex` or during `tier=30 mc.attack`. On deaths #2 and #7, `reflex tier=40 mc.use` (eating) ran for 969ms and 1153ms, was preempted (`aborted_clean`) by `tier=30 mc.attack` just before finishing, and `mc.attack` then failed (`15× BLOCKED` at ~8s timeout, `10× preempted`, `5× INTERRUPTED`).
- **Starting code pointers**:
  - Search reflex arbiter / priority tiers (`tier: 30` vs `tier: 40`, `preempted_actions`) and `test/unit/reflex-preemption-and-drain.test.js` + `test/unit/owner-guard-and-proactive-combat.test.js`.
- **RCA questions to resolve**:
  1. Why does `tier=30 mc.attack` preempt an in-progress `tier=40` eat action when the eat is >60% complete and health is critical?
  2. Why did `mc.attack` hit `10× preempted` (up from 0 in `4271`) and `15× BLOCKED` (~8000ms wall)? Is ranged skeleton kiting / unreachable target causing an 8s lock instead of retreating or shielding?

### P0-3: Navigation `plan_wall` Regression (`search_ms` P50 2.7ms -> 695ms) & `forced_move_correction` Burst Storm (130×)
- **Observed evidence**:
  - `nav.replan_trigger` (`forced_move_correction`) jumped from `2` (`4271`) to `130` (`13759`), concentrated in 3 bursts faster than a 50ms MC tick: `travel-death-1` fired **34 events in 14ms** (`10:49:59.378Z–.392Z`), `pipe-cave-waypoints-1` fired **42 events in 21ms** (`11:15:04.321Z–.342Z`), `pipe-cave-descend-2` fired **53 events in 23ms** (`11:19:08.069Z–.092Z`).
  - `search_ms` median jumped **254×** (`2.73ms -> 694.9ms`), `plan_wall` hit **73×** (vs 48 in `4271`), heavily clustered around cabin construction (`pipe-direct-roof-2` 16×, `place-foundation-door-1` 13×, `build-cabin-final-1/2/3` 21×) and cave navigation.
  - `mc.find:blocks` spiked to `1285ms` and `1825ms` max (avg `21.84ms` vs `0.50ms` in `4271`).
- **Starting code pointers**:
  - `src/body/navigation/executor.ts:255-262` (`correct()` emits `forced_move_correction` and calls `this.clear()` with no debounce/throttle).
  - Caller(s) of `executor.correct()` (check listener registration/leak across epochs or packet-burst handling).
  - Path planner budget / wall-clock cutoff and `mc.move:safe:to` stance/goal selection around dense building structures (doors, slabs, scaffolding, walls).
- **RCA questions to resolve**:
  1. Why is `correct()` called 34–53 times in 14–23ms? Duplicate `forcedMove` listeners accumulating across reconnect/respawn epochs, or unthrottled server teleport/position correction loop?
  2. Why did `search_ms` P50 hit ~695ms during building? Is `place` repeatedly requesting unreachable/enclosed targets or invalid stances that force full-budget A* exhaustion?
  3. What caused two `mc.find:blocks` calls (`survey-start-1`, `pipe-mine-for-owner-1`) to block the event loop for 1.3s–1.8s?

### P1-4: Playbook Gaps Forcing 64 Inline JS Workarounds (Breaking `4271`'s Zero-Inline Benchmark)
Breakdown of the 64 inline JS jobs in `13759`:
1. **Multi-furnace batch smelting & reclaim (29 inline jobs)**: `produce` lacks clean multi-furnace orchestration and drain+reclaim workflow; also led to `21/24` `mc.window:quickMove` `empty_slot` errors in ad-hoc scripts.
2. **Blueprint / building foundation clearing & roof placement (12 inline jobs)**:
   - `place` with `blueprintId` hit `OBJECTIVE_BLOCKED: block_mismatch` 4× (`step 734/735/739/802`) on `y=origin.y` (`grass_block`) and later hit `out_of_reach` (12×), `occupied_by_entity` (3×), `unsupported_face` (3×), and `move_timeout` while placing roof/door blocks.
   - Check `src/runner/playbooks/place.js:225-260, 425-465` and `src/daemon/blueprint-manager.ts:575-625` (why `replaceMismatched` / `clearBeforePlace` still stalled on blueprint foundation & why roof scaffolding failed).
3. **Mob hunting fleeing passive animals (10 inline jobs)**:
   - `gather` mob hunting failed 100% (`no_eligible_mob_killed` / `out_of_reach`).
   - Confirmed root cause in `src/runner/playbooks/gather.js:614`: calls `mc.attack({ entityId: target.id, radius: range, maxHits: 12 })` without approaching/chasing fleeing mobs after hit 1.
4. **Misc equip / drop / quick diagnostics (8+ inline jobs)**.

### P1-5: Post-Write State & Receipt Gaps (`inventory_unobserved`, `mc.use:held:tap`, `quickMove`)
- **`inventory_unobserved` deadlocking pipelines (3× consecutive 2ms failures, `step 303/306/312`)**: After an interrupted window left `slotSnapshot().stale === true`, `src/daemon/mission-objective-accounting.ts:727-735` rejected pipeline starts with `INTERRUPTED` without auto-refreshing slots or providing a recovery hint, forcing the agent to search `src/` mid-game.
- **`mc.use:held:tap` 100% unconfirmed (`3/3` `missing_server_receipt` -> `effects: "unknown"` -> `UNCONFIRMED_EFFECT`)**: Investigate whether `held:tap` is being used for block placement or lacks a valid server confirmation predicate; either reject placement via `held:tap` with a hint pointing to `block:place` / `place` playbook, or fix server receipt matching.

### P2-6: Tool Economy, Chat Interruption, Schema Ergonomics & Observability
- **`stderr` ×18.5 bloat (`15,597` emitted chars vs `845`)**: Repeated per-action failure JSON lines inside `run_script` `stderr` flood agent context; add deduplication/summarization (e.g., collapsing repeated `empty_slot` / `search_budget` lines).
- **Recurring `BAD_ARGUMENT` schema traps (`5` in `13759`, `4` in `4271`)**:
  - `pipeline.revise` rejects `silent` / `sync_wait_ms` / `queue_mode` / `replace_job_id` at runtime rather than via discriminated MCP schema.
  - `travel` `overland` requires `intent: "overland"`.
  - `mc.observe({ what: "blocks", positions })` hard cap `1..128` not prominent in index/hints.
  - `mc.window:craft` (`BAD_ARGUMENT` 2×) failed on missing crafting table / recipe prerequisites.
- **Mid-game source-code diving (10 `read_file` calls into `src/` during live play)**: Agent had to read `src/contracts/playbooks.ts` (4×), `sustain.js` (2×), `place.js` (2×), `mission-objective-accounting.ts` (1×), `blueprint-manager.ts` (1×), driving `handover_gap_ms` max to `73.5s` and owner chat reply latency max to `55.0s`. Surface hidden invariants in tool schemas and error `hint`s first, and only add compact pointers to `playbooks-index.md`.
- **Chat interruption sensitivity**: `non_directive_no_interruptions` dropped from `77.8%` (`4271`) to `48.3%` (`29/60` in `13759`), paired with `27` `stop` calls and `6` `owner_query_yield` stops.
- **Observability gaps**:
  - `trace.ndjson` `death` events record `deathCause` as the cancelled action (`paused_by_reflex`, `INTERRUPTED`, `move_timeout`) rather than the actual Minecraft damage source / killer entity (drowning, skeleton arrow, fall, etc.).
  - `daemon.log` contained zero matching `2026-12-13` lines for these events (check log rotation/flush or timestamp format in `C:\Users\MECHREVO\.gemini-ovo\daemon.log`).
  - Add a one-command snapshot archival script (`metrics.json` -> `metrics-history/<ts>-<tag>.json`) with scenario metadata.

---

## 5. Primary Evidence & Reference Paths (Do Not Re-Dump; Inspect Directly)

- **Live Telemetry**:
  - Current run (`13759`): `C:\Users\MECHREVO\.gemini-ovo\metrics.json`
  - Previous run (`4271`): `C:\Users\MECHREVO\.gemini-ovo\metrics-history\2026-12-08T11-22-10-iron64-4271.json`
  - Earlier mixed run (`6704`): `C:\Users\MECHREVO\.gemini-ovo\metrics-history\2026-12-07T06-31-50-play-6704-end.json`
  - Earlier mining run (`4076`): `C:\Users\MECHREVO\.gemini-ovo\metrics-history\2026-12-08T05-45-52-session-4076-mining.json`
  - Flight-recorder trace (covers both `2026-12-08` and `2026-12-13`): `C:\Users\MECHREVO\.gemini-ovo\trace.ndjson`
  - Log inspector CLI: `d:\Workspace\01-项目\04-游戏Mod\我的世界\GeminiOVO\scripts\logs-inspect.mjs` (`npm run logs`)
- **Pre-Computed Analysis Artifacts (from this session, ready to inspect)**:
  - Metrics side-by-side output: `C:\Users\MECHREVO\.gemini\antigravity\brain\06083f20-61e3-4ef4-a790-5c6e7170faa6\scratch\out-metrics.txt`
  - Trace summary (`13759` vs `4271`): `C:\Users\MECHREVO\.gemini\antigravity\brain\06083f20-61e3-4ef4-a790-5c6e7170faa6\scratch\out-trace.txt`
  - Deaths / bursts / MCP errors deep-dive: `C:\Users\MECHREVO\.gemini\antigravity\brain\06083f20-61e3-4ef4-a790-5c6e7170faa6\scratch\out-deep-dive.txt`
  - Root-cause & inline JS breakdown: `C:\Users\MECHREVO\.gemini\antigravity\brain\06083f20-61e3-4ef4-a790-5c6e7170faa6\scratch\out-root-causes.txt`
- **Repo Architecture & Docs**:
  - `d:\Workspace\01-项目\04-游戏Mod\我的世界\GeminiOVO\AGENTS.md`
  - `d:\Workspace\01-项目\04-游戏Mod\我的世界\GeminiOVO\docs\README.md`
  - `d:\Workspace\01-项目\04-游戏Mod\我的世界\GeminiOVO\README.md` (lines 80–107 for live benchmark methodology)
  - Recent fix commits for context: `git show 0acee4b --stat` and `git show 476be3d --stat`

---

## 6. Suggested Skills

When picking up this handoff, invoke these skills as appropriate:

1. **`correct`** — Enforce the highest-leverage fix hierarchy (architecture -> types/schema/lint -> behavior regression tests -> docs last) and prove each check/test fails on the real `13759` defect before fixing.
2. **`tdd`** — Write failing regression tests through real validation/wrapper layers (`DaemonCore`, `abortable`, reflex arbiter, `move-executor`, `place`/`gather` playbooks) before modifying `src/`.
3. **`codebase-design`** — Evaluate module seams for reflex arbitration (eating vs attack vs vital escape), navigation correction throttling, and playbook deepening (`gather` mob chasing, `place` blueprint prep, multi-furnace `produce`).
4. **`writing-for-agents`** — If touching MCP tool descriptions, `playbooks-index.md`, or `AGENTS.md`, keep always-loaded context lean and put constraints in schemas/error `hint`s instead of verbose prose.
5. **`agy-dart`** — Use `batch_search`, `read_slices`, `apply_edits`, and `run_checks` for fast multi-file codebase investigation and verification.

---

## 7. Recommended First Steps for Receiving AI

1. Verify repo & telemetry state (`git status`, `git log -n 5`, check `metrics.json` `collected_at` is still `2026-12-13T11:52:50.496Z`).
2. Start RCA on the three P0s in parallel:
   - Inspect `executor.correct()` callers in `src/body/navigation/` to explain the 34–53× `forced_move_correction` burst in 14–23ms and the 254× `search_ms` median jump.
   - Inspect reflex arbiter & `move-executor.ts` for (a) `tier=10` drowning escape yielding to `tier=50` jobs and failing under cave ceilings, and (b) `tier=30 mc.attack` preempting `tier=40` eating and hanging 8s on `BLOCKED`.
3. Produce a concrete, wave-ordered fix & optimization plan with exact file seams and verification tests before editing `src/`, then verify all changes with `npm run ci`.
