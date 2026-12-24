# Walk and turn

One instruction moves the companion and turns it towards its starting position.

## Sub-features

- `plan` covers move_to and look_at in one bounded submission.

- `objective` covers inventory, held item and position without an ordered action list. The fixture removes stock during movement.

## How to get to it (user POV)

Ask the joined companion to move three blocks on level ground and look back.

## Driving it with verify-geminiovo

Preconditions: [Launch requirements](../SKILL.md) hold and the temporary server passes its doctor checks.

- **Run** `node tools/verify-forge.mjs plan`.
- **Verify** Submit move_to with range 0.6 and look_at in one plan. Check two completed steps by request ID, plus a three-block displacement along X and no displacement along Z in companion_status.
- **Proof** Read the named checks in `forge/build/verification/` after the server closes.

Run `node tools/verify-forge.mjs objective` to verify final counts, hand and feet, idempotence, recovery and stop. For local profiling only, run `node tools/verify-forge.mjs profile`. Inspect the matching JSON and local JFR by phase. Never upload raw recordings. See [the verification guide](<../../../../docs/20. 执行：伙伴通用交互重构.md>).

## Gotchas

This checks server position and action completion. Watch from a second game client to assess head motion or visible timing.
