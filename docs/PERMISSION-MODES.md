# Permission modes


TerminalX's five modes are its own vocabulary; each maps onto flags the
two CLIs already have. This is the whole mapping:

| Mode | Claude Code | Codex |
| --- | --- | --- |
| **Plan** — read and plan only | `--permission-mode plan` | `-a on-request -s read-only` |
| **Ask every time** — every edit and command waits for you | `--permission-mode manual` | `-a on-request -s workspace-write`, plus a `PreToolUse` hook gate on *every* tool |
| **Auto** — routine actions approved, risky ones ask | `--permission-mode auto` | `-a on-request -s workspace-write` |
| **Accept edits** — edits go through, commands still ask | `--permission-mode acceptEdits` | `-a on-request -s workspace-write` |
| **Bypass** — nothing asks | `--permission-mode bypassPermissions` | `--dangerously-bypass-approvals-and-sandbox` |

Three things are worth knowing:

- **Codex has fewer knobs than Claude.** codex-cli 0.152 accepts only
  `on-request` or `never` for `-a`, so Auto and Accept edits land on the same
  pair as Ask every time. What separates Ask every time is not a flag:
  TerminalX gates every tool through the `PreToolUse` hook, which is the
  only way to be asked about a tool Codex would otherwise have run without asking.
- **Bypass means what it says** on both. No sandbox, no approvals, nothing
  asked. Use it only in a tree you would be happy to throw away.
- **Claude Code refuses Bypass as root**, as on a server whose only user is
  root. The chat runs in Auto instead and says so. See
  [Which user to run as](HEADLESS-SERVER.md#which-user-to-run-as).

The source of truth is `normalize_mode` in
`src-tauri/src/harness/claude/mod.rs` and `stance` / `asks_every_tool` in
`src-tauri/src/harness/codex/mod.rs`; both are covered by tests that assert
every mode names something the CLI will accept.

