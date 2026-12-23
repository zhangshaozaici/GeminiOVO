# Join and observe

A controller joins once, sees usable facts and reuses an unchanged scan.

## Sub-features

- `observe` covers join, narrow block scans, inventory fluids, block properties and ordered container queries.

## How to get to it (user POV)

Use the paired companion's join action and request a nearby scan. Read only the companion's own inventory.

## Driving it with verify-geminiovo

Preconditions: [Launch requirements](../SKILL.md) hold and the temporary server passes its doctor checks.

- **Run** `node tools/verify-forge.mjs observe`.
- **Verify** Use companion_join then companion_status. Scan 128 grass cells with want_delta, then send only base_id with the same scope. Check unchanged and measure both payloads. The fixture supplies a water bucket, dry lower slab and empty chest. Require 1000 mB of water, bottom and waterlogged=false, and two distinct ordered container results.
- **Proof** Read the named checks in `forge/build/verification/` after the server closes.

## Gotchas

A missing fluid capability says nothing about the amount. This vanilla fixture verifies an item capability. A modded block tank needs its own installed fixture.
