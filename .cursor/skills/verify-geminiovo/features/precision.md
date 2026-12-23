# Precision and independent rendering

## Sub-features

Check face-local coordinates and yaw constraints, then a native state conflict and moving off-hand use.

## How to get to it (user POV)

Aim at different parts of the same surface, turn around, then approach another target while crouching. Hold an item in the off hand while walking and cancel it.

## Driving it with verify-geminiovo

Follow [launch requirements](../SKILL.md). Run `node tools/verify-forge.mjs precision` or `all`. Compare independently observed properties, remaining stack, displacement and completed steps. A conflict must fail in preview before consuming an item. Use `node tools/verify-forge.mjs observer --open-game-window` only on an available dedicated graphical desktop. Check actual remote render samples for head/body separation, swing, crouch, moving use and subsequent release.

## Gotchas

The observer can take focus and capture the mouse. It is never part of all or CI. It uses a temporary development client and a loopback-only offline fixture. A client startup failure leaves visuals unverified. Do not infer human likeness from render events. Timings include game and scheduler work.
