# Stop and reopen

After stopping a task the owner can give a new instruction immediately, including after reopening the world.

## Sub-features

- `stop` covers stop, task settlement, fresh work and restart.

## How to get to it (user POV)

Use the paired MCP emergency stop during a pending wait. A bound human can also use /geminiovo stop in game.

## Driving it with verify-geminiovo

Preconditions: [Launch requirements](../SKILL.md) hold and the temporary server passes its doctor checks.

- **Run** `node tools/verify-forge.mjs stop`.
- **Verify** Start a 200-tick wait. Send stop and check that the task is stopped while the companion accepts a fresh look_at plan. Stop again, reopen the same save, verify the new instance and run another plan without any unlock call.
- **Proof** Read the named checks in `forge/build/verification/` after the server closes.

## Gotchas

The console shutdown command and the MCP emergency stop have separate purposes. The in-game /geminiovo stop command needs a bound human client. The cancelled task stays terminal.
