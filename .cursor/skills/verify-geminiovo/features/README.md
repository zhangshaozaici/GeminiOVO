# GeminiOVO verification map

Use [Launch and Doctor](../SKILL.md) before driving. Each command creates and cleans a dedicated Forge flat world. Tests use a synthetic local binding, scheduled console fixtures and an authenticated HTTP session. No human owner or client is connected.

| Journey | Command | Independent proof |
| --- | --- | --- |
| [Join and observe](observe.md) | `node tools/verify-forge.mjs observe` | Status, block snapshot, unchanged reply, item fluids and container views |
| [Walk and turn](plan.md) | `node tools/verify-forge.mjs plan` | Position and completed steps |
| [Reject occupied placement](placement.md) | `node tools/verify-forge.mjs placement` | Unchanged ground and position with specific failure |
| [Long input sequence](series.md) | `node tools/verify-forge.mjs series` | Verify 100 changed targets with one plan, no break or place budget |
| [Continuous replacement](batch.md) | `node tools/verify-forge.mjs batch` | Six steps, changed cells, consumption and request deduplication |
| [Stop and reopen](stop.md) | `node tools/verify-forge.mjs stop` | New work before and after restart, old task stays cancelled |

Keep exactly four H2 sections in each feature. Add a named mode and include it in `all` before claiming automation. Record the exercised entry point and result. A missing prerequisite fails the journey. A CLI bridge test cannot cover a spectator view, a manual command or a particular modpack. Keep raw fixtures and private endpoints out of proof.
