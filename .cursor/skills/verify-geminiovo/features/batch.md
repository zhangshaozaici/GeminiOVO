# Continuous replacement

One authorized instruction replaces multiple targets without a model turn per click.

## Sub-features

- `batch` covers for_each_pos, ordered break then place, auto-equip, receipt, deduplication.

## How to get to it (user POV)

Select the three seeded dirt cells and request one ordered replacement operation.

## Driving it with verify-geminiovo

Preconditions: [Launch requirements](../SKILL.md) hold and the temporary server passes its doctor checks.

- **Run** `node tools/verify-forge.mjs batch`.
- **Verify** Require three dirt cells and three cobblestone items. Submit a line with count 3 and two body steps. Check completed_steps=6, three cobblestone cells and zero remaining cobblestone in inventory. Require no extra wasted speculative routes. Repeat the same request_id and verify the same job with deduplicated=true.
- **Proof** Read the named checks in `forge/build/verification/` after the server closes.

## Gotchas

A successful submission alone proves no mutation. Do not relax the count when the fixture, placement budget or inventory is missing.
