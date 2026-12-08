# Contributing to GeminiOVO

Thank you for your interest in contributing to GeminiOVO!

## Prerequisites

- **Node.js `>= 22.13.0`** (required for `--permission` worker sandboxing and built-in TypeScript support in tooling)
- **Minecraft Java Edition `1.20.1`** (vanilla, Open to LAN or dedicated server) for live in-game verification

## Development Setup

```bash
git clone https://github.com/zhangshaozaici/GeminiOVO.git
cd GeminiOVO
npm install
npm run build
npm test
```

## Architecture Boundaries

`src/` follows a strict 6-layer acyclic dependency order enforced by `npm run verify:static`:

```text
contracts  <-  policy  <-  body & runner  <-  daemon  <-  bridge
```

Key invariants guarded automatically by CI:
- Zero external LLM/TTS SDK dependencies and zero circular imports.
- Strict TypeScript (`strict: true`, `allowJs: false`, `allowUnreachableCode: false`, zero explicit `any`, zero `as unknown as`).
- Playbook/helper files under `src/runner/playbooks/` are zero-import JS checked with `tsconfig.playbooks.json` (`checkJs: true`).
- MCP tools, `mc.*` primitives, and reference docs under `plugin/skills/play-minecraft/references/` are generated from `src/contracts/` via `npm run gen:api` — never edit generated reference docs by hand.

## Testing & Verification Workflow

- Fast type check while editing: `npm run typecheck`
- Targeted unit test: `npm run test:unit -- <keyword>`
- Standard local check (static gate + unit suite): `npm test`
- Full CI gate before opening a PR (includes temp-dir default & portable plugin install checks): `npm run ci`

All unit tests must remain strictly isolated (use `mkdtemp(tmpdir())`, never read or modify real user `~/.gemini-ovo/` or host client config files).

## Pull Request Guidelines

1. Keep PRs focused on a single feature, bug fix, or cleanup.
2. Add or update unit tests covering cross-boundary behavior for any contract, security, concurrency, or receipt-handling change.
3. Run `npm run ci` locally and state clearly in your PR whether changes were verified by offline unit tests only or also tested on a live Minecraft 1.20.1 server.
