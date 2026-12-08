# Security Policy

## Security Model

GeminiOVO is designed around strict local isolation and least privilege when connecting an AI agent to Minecraft:

1. **Sandboxed Script Execution**: Agent-submitted scripts and built-in playbooks run inside an isolated worker child process launched with Node `--permission` and a hardened `ShadowRealm`. Host-side `acorn` AST gating rejects unauthorized `import` / `require` smuggling before execution.
2. **Untrusted Game Input**: In-game chat messages, signs, and entity names are always treated as untrusted data. Only player identities explicitly listed in `~/.gemini-ovo/profiles.json` (`owners` / `friends`) receive command authority or friend privileges.
3. **Loopback-Only Daemon Auth**: The persistent local Daemon binds strictly to loopback (`127.0.0.1` / `::1`) and authenticates Bridge and CLI requests via HMAC-SHA256 challenge-response backed by `~/.gemini-ovo/daemon.key` (enforced `0600` non-symlink file on POSIX systems).
4. **No Arbitrary Server Redirection**: The AI agent cannot connect to arbitrary IP addresses or inject credentials via tool arguments; `connect` only selects preconfigured profiles from `~/.gemini-ovo/profiles.json`.
5. **Command & Write Policies**: Slash commands are audited by `CommandPolicy` (`cheatShortcuts: false` by default), and optional `protectedRegions` / `authorizedZones` constrain block edits.

## Reporting a Vulnerability

If you discover a sandbox escape, authentication bypass, privilege escalation from untrusted game chat, or path-traversal issue:

- **Do not** open a public GitHub issue with exploit details.
- Report it privately via GitHub Security Advisories (`Security` -> `Report a vulnerability`) or by contacting the maintainer directly.
- Include reproduction steps, Node.js version, OS, and affected file/line if known.

We aim to acknowledge reports promptly and release fixes with regression tests.
