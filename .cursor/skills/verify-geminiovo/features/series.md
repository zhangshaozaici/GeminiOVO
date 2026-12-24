# Continuous right-click input

One instruction operates a sequence of existing targets. Each target must change in the game and be attributed to a completed step.

## Sub-features

- `series` covers positional batches, automatic approach, aiming, native use, scoped event waits and a full before/after observation.

## How to get to it (user POV)

Ask the joined companion to activate the 100 switches in a designated area. This fixture is one instance of the general `use_block` action.

## Driving it with verify-geminiovo

Preconditions: [Launch requirements](../SKILL.md) hold and the temporary server passes its doctor checks.

- **Run** `node tools/verify-forge.mjs series`.
- **Verify** Observe 100 unpowered levers. Issue one plan of ten positional rows with zero break and place budgets. Only continue waiting for that job, never submit more work. Read back the same 100 coordinates and check every powered property plus 100 completed steps.
- **Proof** Inspect the retained verification JSON for submitted, completed, observedOn, polls, elapsedMs and the encoded size of the same steps with and without shorthand.

## Gotchas

The setup command only creates the unpowered targets. A skipped click, missing cell, truncated read or unrelated replacement fails the journey. A single submission can involve multiple read-only waits. Job duration includes server clock, walking and aiming. It does not measure host inference time or model tokens.
