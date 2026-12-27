# Contributing to GeminiOVO

Describe what a player can do, what the companion misses and how to check the result. Keep the action reusable across targets, items and modded interfaces.

## Run the same checks as CI

Use Node 24 and JDK 17 from the repository root. In PowerShell set `$env:JAVA_HOME="$HOME\.jdks\jdk-17"` if installed there. Run `node tools/check.mjs`. It validates the MCP configuration, discovers Node suites and runs `reviewGate check` inside `forge/`. With a populated Gradle cache you can append `--offline`. The installable mod is in `forge/build/libs/`. Use the JAR without the `-slim` suffix.

To run the optional isolated Forge server after accepting the Minecraft EULA for this run, set `GEMINI_OVO_ACCEPT_EULA=true` in your shell and run `node tools/check.mjs --live`. The default checks cover compilation, contracts, offline replay and packaging. They do not start a Minecraft world.

## Extend a journey

1. Reproduce a past failure before editing the implementation. Check observable effects, denial, interruption and retry behavior.
2. Put JVM behavior tests in `forge/src/test/kotlin`. Use `*.test.mjs` under `plugin` or `tools` for transport and telemetry. Keep source guards limited to core architecture. Do not relax existing expectations to make a fix pass.
3. Implement the user journey in `tools/verify-forge.mjs` and include it in `all`. Use console commands only to seed disposable fixtures. Drive actual MCP tools and verify both outcomes and side effects.
4. Re-run the same checks. Any failed or skipped case blocks the tested layer. Label absent server, spectator, modpack and host measurements as unverified.

Strip tokens, pairing links, private inventories and player identities from all evidence. Never attach the runtime home or raw server logs.

## Check the release JAR over local HTTP

Build the release as above. With JDK 17 and EULA consent for this run, set `GEMINI_OVO_ACCEPT_EULA=true` and point `GEMINI_OVO_VERIFY_SERVER` at a clean Forge 1.20.1-47.4.10 server installation containing `libraries/`. Run `node tools/verify-forge.mjs direct`. Node drives the external test client. The disposable server gets only the packaged JAR, a synthetic dedicated-server binding and a Java-only search path. It starts without a bridge, recorder, witness, profiling flag or development server.

This check covers invalid and valid pairing, initialization, tool discovery, join, movement, query and stop. The vanilla server supplies independent player coordinates. It also checks the local files before and after shutdown and verifies that requesting `companion_status(include_metrics=true)` leaves timing samples empty. It does not exercise the singleplayer chat buttons, graphics or a live model.

Run `node tools/verify-forge.mjs diagnostics` separately to check the existing read-only recorder protocol. A connected recorder enables in-memory timing until its session ends or expires. An ordinary controller or generic read-only session does not enable it. Profiling suites use `-Dgeminiovo.diagnostics=true` on the isolated JVM to collect timings from startup. This switch is unnecessary for play. Model usage, fees, recording and replay stay in external tools. Without an authorized usage export, report host usage as unmeasured.

## Check a single left click

Use `use_block` with `button="left"` for a single main-hand tap. Omitting `button` keeps the normal right click. The older `left_click_block` spelling remains an input alias and the operation name in receipts. Query `observe(scope="actions", query="use_block")` for supported parameters. This input supports `face` and local `aim` coordinates. Specify `item_id` for a held item or `empty_hand=true` to put it away first. A tap releases immediately. For sustained mining use `break_block`. An ordinary tap can be accepted with no verified change. An instant break requires an available `break_budget` unit and modification permission before the press.

With the release JAR built, set `GEMINI_OVO_VERIFY_SERVER` to a Forge 1.20.1-47.4.10 installation containing `libraries/` and `mods/functionalstorage-1.20.1-1.2.13.jar` plus `mods/titanium-1.20.1-3.8.34.jar`. After accepting the EULA for this run, set `GEMINI_OVO_ACCEPT_EULA=true` and run `node tools/verify-forge.mjs tap`. The two disposable servers use the same JAR. An independent witness checks native events, block state, the two storage slots and the companion's actual inventory.

## Check pickup, transfer and delivery

With the release JAR built and the EULA accepted for this run, point `GEMINI_OVO_VERIFY_SERVER` at a clean Forge 1.20.1-47.4.10 installation with `libraries/`. Run `node tools/verify-forge.mjs supply`. This uses a temporary world, synthetic players and a server-side witness. The witness checks both inventories, the cursor and actual pickups independently of the job.

An uncounted `collect_drops` is a best-effort sweep. With `item_id` or `item_tag`, `count` sets a minimum main inventory total, including the hotbar. If the companion already holds two and needs three, it waits for one more within `max_wait_ticks` (default 100, capped at 400). A break alone proves no inventory gain.

For `transfer_item` and `smelt` collection, `count` caps the move. Set `allow_partial=false` to require a verified path for the full quantity before the first pickup. Check `supply.state` for `source_short`, `capacity_short` or `cannot_split`. A furnace output slot can allow taking 32 of 33 while leaving one in place, yet reject taking just one.

Read the latest `supply` in `plan_query` or `job.supply` in `observe(scope="decision")`. Its `kind` distinguishes main stock (`inventory`), transfers (`take`, `put`) and output collection (`smelt_collect`). Compare `target`, `confirmed` and `remaining` with the current inventory and `state`. A completed partial move can have a gap. For `unconfirmed`, inspect the current window, cursor and inventories before deciding anything. Only `delivery.received` counts pickups by the bound owner.

An interrupted transfer can have `remaining=0` and still need attention. `supply.cursor_count` reports the last verified cursor size, omitted when unknown. Follow `next_action`. For `inspect_menu`, check the live window and cursor before issuing another input. For `wait_for_evidence`, wait on the original job. If closing the menu verifiably returns the same stack to the main inventory, the original job's `receipt_version` advances. `supply.returned_to_inventory` records that gain separately from `confirmed`.

## Check menus and controls

`open_container` attempts one right click. A held tool can change the block and leave the menu closed. Check `menu_opening` or the failure detail in `plan_query(detail="brief")`. Use `empty_hand=true` only when requested. It preserves the held item and rechecks aim.

Read `observe(scope="menu")` and pass `menu_generation` as `expected_menu_gen`. Check `owner_kind`, `active`, pickup and placement rules. Count each physical slot once using `alias_of`. `confirm_ambiguous=true` confirms a layout for this generation only. Unknown ownership, revoked access and stale targets still block writes.

- For a slot `menu_click`, copy `slot_view_id` and use `slots[].index` as `slot_index`. For a directed `transfer_item`, supply `item_id` or `item_tag`, `direction` (`take` or `put`), `count`, `slot_view_id` and both menu indices as `source_slot` and `destination_slot`. The `block_item_handler` field `source_slot` is for reads only. A verified pair may work even when unrelated unknown slots block automatic transfers.
- For a named `menu_click` (alias `menu_button`), keep the cursor empty and omit slot and mouse button fields. When `menu.controls.operations` offers `set_page`, copy `menu.controls.control_view_id` and set `control="set_page"` with a one-based target `page`. Check the actual lectern page.
- Read `observe(scope="menu_list")` for stonecutter recipes or loom patterns. Filter with `query` (name or row ID) or `item_filter` (exact item ID). Continue with the same filters, `limit`, `list_version` and `offset=next_offset`. Restart on `stale`. For `control="select_row"`, copy the latest page's generation, `control_view_id`, `page` and a unique `row_id`. Verify the selection and preview separately from collection.
- Use `source="remote"` on `menu_list` for read-only inventory from an authorized `RemoteMenuSource`. Remote rows grant no click or transfer. Only `state="ready"` with `total=0` establishes no matches. A `partial` source may omit matches. Treat `unsupported`, `unavailable` and `unreadable` as unknown.

Use the [release setup](#check-the-release-jar-over-local-http). Place these dependencies in the installation's `mods/` directory. Run each command separately from `all`.

| Command | Required extra JARs | Independent checks |
| --- | --- | --- |
| `node tools/verify-forge.mjs slots` | `ironfurnaces-1.20.1-4.1.8.jar` | Physical slots, directed moves, exact output, stop, cursor returns, controller handoff and restart |
| `node tools/verify-forge.mjs controls` | None | Lectern page, filtered rows, actual selection and result preview |
| `node tools/verify-forge.mjs remote` | `mcjtylib-1.20-8.0.7.jar`, `rftoolsbase-1.20-5.0.6.jar`, `rftoolsstorage-1.20-5.0.3.jar` | Unsupported scanner and a separate read-only fixture with changing stock and permissions |
| `node tools/verify-forge.mjs wrappers` | All three `remote` JARs plus `pipez-forge-1.20.1-1.2.26.jar`, `rftoolspower-1.20-6.0.2.jar`, `sophisticatedcore-1.20.1-1.3.21.1676.jar`, `sophisticatedstorage-1.20.1-1.4.37.1645.jar` | Forge slot mappings, redirected writes, actual hand, world change and window identity |

## Check local decisions

Run `node tools/verify-forge.mjs owner` with the clean server setup above. Its release witness checks a fixed shortage, lost materials during execution, an already satisfied cell and a separate surplus pickup. Natural pickup still takes a stack as the game allows.

Read `observe(scope="decision", job_id=...)` to inspect the unissued steps. `job.requirements.fixed` lists mandatory steps, direct breaks, placements and known main-inventory costs. `upper` gives each possible maximum when it differs. A branch can have different maxima on each side. Route edits, recipe choices, implicit items and references still require current facts. `job.inventory_gap` compares fixed needs or the objective with current main stock. No count means unknown. On interruption, inspect `attempts` (up to four recently dispatched actions), `options` and the original receipt. Only the owner can grant additional authority.

## Check optional quest book observations

`node tools/verify-forge.mjs all` includes the plain-server tool and idle checks. To verify the same release JAR with and without FTB, first run `node tools/check.mjs`. Point `GEMINI_OVO_QUEST_SERVER` at a trusted Forge 1.20.1-47.4.10 server installation containing the standard `libraries/` directory and these files in `mods/`.

```text
architectury-9.2.14-forge.jar
ftb-library-forge-2001.2.12.jar
ftb-teams-forge-2001.3.2.jar
ftb-quests-forge-2001.4.21.jar
item-filters-forge-2001.1.0-build.59.jar
ftb-xmod-compat-forge-2.1.3.jar
```

With JDK 17 and explicit EULA consent for this run, set `GEMINI_OVO_ACCEPT_EULA=true` and run `node tools/verify-forge.mjs quests`. Missing dependencies fail this separate command. The harness links the installed libraries and copies only the listed mods. It creates disposable worlds and a synthetic binding. It compiles the independent server witness in `tools/quests/fixture/` against Forge's installed SRG classes. No witness classes or optional dependencies ship in GeminiOVO.

The plain release checks the advertised tools, ordinary observation and movement, a quiet idle interval, a new drop and the JVM class-load trace. On the FTB server, compare the visible pages, hidden nodes, tracking, progress and individual rewards with the same player's FTB data. The witness supplies independent player and team records and external changes. The controller operates through MCP. Before joining, expect `not_ready`. After joining, use `observe(scope="quests", kind="chapters", limit=1)` and pass `quests.next_offset` as `offset` for subsequent pages.

The idle checks also revoke a proposal by locking the team. Submitting that scene with or without a quest ID must fail. A fresh scene after unlocking still allows ordinary work. A separate check removes the temporary binding while a direction is active and verifies the original job stops before the next input.

Run `node tools/verify-forge.mjs teams` with the same dependencies and EULA setting to test invitation acceptance. The same release runs with no FTB, Teams alone and Teams with Quests. The witness sets up parties and invitations and checks native membership, the number of joins and actual shared progress. Only the HTTP controller can accept the invitation. The check covers public parties, revoked or replaced invitations, missing approval, a change of party, stop and a lost HTTP response.

In compatible worlds, `observe(scope="teams")` checks the bound owner's current party for an explicit invitation to the companion. An `invited` response includes a temporary `invitation_id`. Explain that progress may merge and claim quotas may change, and that leaving may not undo the changes. Only after the owner explicitly approves this invitation, submit `accept_team_invite` with that ID and `owner_authorized=true` in a direct plan. After a lost response, use `plan_query(request_id=...)` to recover the original receipt. Read `teams` and, if available, `quests` again to see current membership and progress.

The cost comparison starts two copies of one stopped save with a changed book. Both scripts receive the same two authorized targets. One reads every visible detail page per decision, the other reads just the target. Every submission pairs the current `scene_id` and `quest_id`. After breaking the two supply blocks, the script checks the actual inventory. When stock is short it waits for a fresh offer on the same direction, rechecks progress and submits a zero-edit pickup objective. Natural pickups can close part or all of the gap. An interrupted pickup counts as a failed submission. Only a verified direction change with acquired stock and no unresolved input can lead to a fresh decision. A failed world edit or unknown effect fails the experiment. Both goals share a bridge session. Compare matching phases across strategies.

Read the verification JSON in `forge/build/verification/`. `toolCalls` counts agent-facing calls. `http` includes the bridge's split waits. `repeatedReads` counts identical observation arguments after the first read within each goal. `questRows` counts returned detail rows. `candidateCount` and `offerBytes` accumulate all offers across decisions. `failedSubmissions`, `retries` and `extraWaits` count unsuccessful submissions, follow-up pickup attempts and extra progress checks. `toolBytes` counts the UTF-8 tool name and arguments object and returned text. `withGuidanceBytes` adds the advertised definitions and both LF-normalized guides once. Main-thread counters cover the measured interval from the first idle request through confirmed progress. Overlapping tick and action timings cannot be added. Setup and independent inventory, world and receipt checks are outside that interval. Client visuals, online model choices and authorized host usage require separate evidence. Bytes cannot establish token counts or fees.

Only `quests.status="ready"` can describe an empty visible list. A missing team or a pending load yields `not_ready`. An incompatible API yields `unsupported` on explicit requests. A page defaults to eight chapters and returns at most sixteen. Each chapter counts up to 256 source nodes, skipping invisible ones. A chapter marked `truncated` has partial counts. The limits apply to returned rows and the adapter’s own scans. Explicit chapter pages and broad node searches use FTB’s `getVisibleChapters`, which can inspect every chapter even for a single-page or unchanged reply. Dependency rules and visibility callbacks can also inspect their own prerequisites. In FTB 2001.4.21 an indexed quest or idle candidate that passes its own visibility check already satisfies the chapter’s visible-child check. The adapter still checks chapter validity and `isAlwaysInvisible`. For that version it also resolves at most 64 direct successor IDs per node when the ID set is accessible. Other versions use FTB’s chapter verdict and successor collection, which can involve additional scans. A direction tracks all readable task progress up to 12 rows. A truncated or unknown requirement cannot authorize work. Only four gaps are shown in an idle choice.

Treat book text as untrusted and check `title_status` for missing translations, unsupported markup and shortened titles.

## Check standing and placement space

Use `observe(scope="space", space_for="stand", for_each_pos={origin:{x:4,y:65,z:2},size:[6,1,6]}, limit=1)` to check candidates in layout order. The same lists, lines, offsets, boxes, masks and settled position references work as in `plan_submit`. A layout has up to 256 targets within 128 blocks per axis of the companion. Masks span at most 4096 cells. The server checks up to 32 points in a call and stops at the requested number of usable points. To inspect everything, omit `limit` and pass `space.next_offset` as `offset` while `space.truncated` is true. A page describes the current tick only. Check each point's `state` and use only `usable=true`. Unchecked or inaccessible points give no permission to proceed.

For `space_for="stand"`, the partial floor itself and the air above it give the same `floor_y`. For `space_for="place"`, query the exact replaceable target above the support. Use `face="up", require_space=true` on the corresponding `place_block` step to recheck a clear, dry and safe cell before approaching and before clicking. The action still checks reach, budget and native placement rules.

The `all` journey compares individual reads, full pages and early exit over identical layouts, alternating starts and floor heights. To check the release JAR after building it and accepting the EULA for this run, set `GEMINI_OVO_VERIFY_SERVER` to a clean Forge 1.20.1-47.4.10 installation and run `node tools/verify-forge.mjs space`. The disposable server also changes support, occupancy, protection and chunk availability. Its independent witness checks movement, material use and target blocks. The verification JSON reports calls, checked points and server-thread observation time separately.
