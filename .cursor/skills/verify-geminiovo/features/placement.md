# Occupied placement

An impossible placement returns a reason before the companion sets off.

## Sub-features

- `placement` covers target validation, movement suppression and preserved terrain.

## How to get to it (user POV)

Select an occupied cell as the destination of place_block with auto_approach enabled.

## Driving it with verify-geminiovo

Preconditions: [Launch requirements](../SKILL.md) hold and the temporary server passes its doctor checks.

- **Run** `node tools/verify-forge.mjs placement`.
- **Verify** Confirm a grass block seven blocks away. Submit place_block with one placement permitted. Require a failed task with an occupied-target reason, unchanged position and the original block still visible.
- **Proof** Read the named checks in `forge/build/verification/` after the server closes.

## Gotchas

The fixture has an empty hand on a standalone run. A hand error, timeout or budget pause does not satisfy the target check.
