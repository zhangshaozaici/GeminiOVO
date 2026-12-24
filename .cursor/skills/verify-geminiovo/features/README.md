# GeminiOVO verification map

Use [Launch and Doctor](../SKILL.md) before driving. Each command creates and cleans a dedicated Forge flat world. Tests use a synthetic local binding, scheduled console fixtures and an authenticated HTTP session. No human owner is required. Only the explicit observer mode opens a graphical client and may capture the mouse.

| Journey | Command | Independent proof |
| --- | --- | --- |
| [Join and observe](observe.md) | `node tools/verify-forge.mjs observe` | Status, block snapshot, unchanged reply, item fluids and container views |
| [Walk and turn](plan.md) | `node tools/verify-forge.mjs plan` | Position and completed steps |
| [Reject occupied placement](placement.md) | `node tools/verify-forge.mjs placement` | Unchanged ground and position with specific failure |
| [Long input sequence](series.md) | `node tools/verify-forge.mjs series` | Verify 100 changed targets with one plan, no break or place budget |
| [Continuous replacement](batch.md) | `node tools/verify-forge.mjs batch` | Six steps, changed cells, consumption and request deduplication |
| [Precise clicks](precision.md) | `node tools/verify-forge.mjs precision` | Native state, conflicting intent, item count, movement and seven-step handoff |
| [Held clicks and exposed edges](precision.md) | `node tools/verify-forge.mjs continuity` | Lever state and write ticks, failure event, exact bridging cell, cost and elevation after impact |
| [Visible player](precision.md) | `node tools/verify-forge.mjs observer --open-game-window` | Opt-in remote render events on a dedicated desktop |
| [Goal and recovery](plan.md) | `node tools/verify-forge.mjs objective` | One final state, real supply changes, explicit permissions and cancellation |
| [Stop and reopen](stop.md) | `node tools/verify-forge.mjs stop` | New work before and after restart, old task stays cancelled |

Keep exactly four H2 sections in each feature. Add a named mode and include it in `all` before claiming automation. Record the exercised entry point and result. A missing prerequisite fails the journey. A CLI bridge test cannot cover a spectator view, a manual command or a particular modpack. Keep raw fixtures and private endpoints out of proof.
