# Contributing to TerminalX

Thanks for wanting to help. TerminalX is a Tauri 2 (Rust) app with a
React 19 front end, and it drives the agent CLIs you already have installed. That means
the interesting bugs usually live where the app meets a real process, so please
run what you change.

## Prerequisites

- **Rust**, stable toolchain, with `clippy` and `rustfmt`. `rust-toolchain.toml`
  asks for all of it, so `rustup` installs it on the first build.
- **Node** 24 or newer (`.nvmrc`) and **pnpm** (`corepack enable`, which reads
  the `packageManager` field and gets the right version).
- **Xcode command line tools** for a dev build. A *full* Xcode install is
  needed for `pnpm tauri build`: the build script links clang's builtins
  archive (`libclang_rt.osx.a`) for the local transcription engine's Metal
  code, and the command line tools alone may not ship it. See
  [docs/RELEASING.md](docs/RELEASING.md).
- **Swift 6** (part of Xcode) for the computer-use helper app that
  `pnpm tauri:dev` and `pnpm tauri build` build first. Without it, set
  `TERMINALX_COMPUTER_MACOS_SKIP=1` for a dev build and the app reports the
  helper as missing. See [docs/COMPUTER-USE.md](docs/COMPUTER-USE.md).
- The **`claude`** and **`codex`** CLIs, logged in, if you want to run agents.
  TerminalX spawns them; it does not bundle or proxy them.
  Codex must support `--no-daemon` (verified with 0.164.0). TerminalX checks
  the resolved CLI's help before fresh or resumed launches. Older CLIs such
  as 0.152.0 and 0.153.4 need upgrading; TerminalX reports this before starting
  an agent instead of falling back to a shared daemon with another tab's identity.
- **zsh** and **ripgrep** are required for the full Rust security fixtures.
  Linux CI installs both; install them locally too before running that suite.
- **On Windows**: the Visual Studio Build Tools with the C++ workload, the
  WebView2 runtime (part of Windows 11), and **Git for Windows**, whose
  `sh.exe` runs setup, archive and action scripts. Local VM tasks are not
  available on a Windows host yet. `pnpm tauri:dev` builds the background runtime
  first; build it once beforehand (`pnpm build:local-runtime --dev`) so the
  dev server is up within Tauri's three-minute wait. The Rust unit tests run
  without the desktop feature (`cargo test --lib --no-default-features`):
  a test executable has no application manifest, so the desktop build's
  common-controls imports do not resolve in one. The fixtures write files
  as they expect to read them back, so run the suite with Git's
  `core.autocrlf` off (Git for Windows turns it on system-wide), for example
  from a home whose `.gitconfig` sets it, and from a folder only your account
  can open: the app refuses state another account could read. Tests that need
  a POSIX shell, `/bin/sh` stand-ins or Linux-only code run on macOS and Linux.
- macOS on Apple silicon, Linux and Windows are checked in CI. Apple native
  helpers and WebKit layout checks run on macOS; on Windows, `desktop-platforms`
  builds the app and runs the library's tests and the frontend's. Every test
  run sees an English (US) locale and UTC (`src/test/system.ts`), and the
  node tests a Linux platform, so the frontend's tests pass in any region.

## Setup

```sh
pnpm install
pnpm tauri:dev
```

`pnpm tauri:dev` runs the badged dev build (`TerminalX Dev`, its own bundle
identifier and Dock icon), so it can sit beside an installed release without
either one clobbering the other's macOS permission grants.

Both builds read the same store at `~/.raccoon`. To keep your development
sessions, projects and settings away from your real ones, point `TERMINALX_HOME`
somewhere else:

```sh
TERMINALX_HOME=~/.raccoon-dev pnpm tauri:dev
```

## The four checks

All four must pass before you open a pull request:

```sh
pnpm exec tsc --noEmit
pnpm vitest run
cd src-tauri && cargo clippy --all-targets -- -D warnings
cd src-tauri && cargo test
```

On Windows the Rust tests run as `cargo test --lib --no-default-features`, set up as
described under **On Windows** above.

`pnpm check` runs the first two together and `pnpm test` runs vitest alone.
The same four run on every pull request in `.github/workflows/ci.yml`, with
portable checks and the full Rust suite on GitHub-hosted Linux for PRs. The
required statuses remain `check`, `frontend`, and `webkit-layout`; `check`
aggregates every job. macOS keeps Clippy, WebKit,
Apple icon checks and native helper checks. The full macOS Rust suite also runs
on main, nightly and PRs selected for Apple-specific changes; see
[CI runners and coverage](docs/CI-RUNNERS.md). Run `pnpm test:computer-macos`
and `pnpm build:computer-macos` too when you touch `native/computer-use-macos`.

Clippy is run with `-D warnings`, so a warning is a failure.

If you have `pnpm tauri:dev` running while you do this, give the cargo commands
their own target directory so the two do not fight over the same lock and
rebuild each other's artifacts:

```sh
CARGO_TARGET_DIR=$PWD/target/check cargo clippy --all-targets -- -D warnings
```

The same advice applies to release builds, and the reasoning is in
[docs/RELEASING.md](docs/RELEASING.md): the Tauri build script re-runs whenever
`TAURI_CONFIG` changes, and `pnpm tauri:dev` sets it.

## Build cache

Cargo never trims `src-tauri/target`. Every build of the app's own crates
leaves its artifacts, its incremental cache and (on macOS) 256 debug-info
object files behind, and each extra `CARGO_TARGET_DIR` above is a second full
cache, so the directory reaches tens of gigabytes within weeks.

`pnpm tauri:dev` prunes it on the way in, and you can run the same thing by hand:

```sh
pnpm clean:build              # prune
pnpm clean:build --dry-run    # say what would go
pnpm clean:build --all        # remove every build dir; the next build is cold
```

A prune keeps the three newest builds of the app's crates and every
third-party crate, so the next build is still warm. It removes a side target
directory (`target/check`, `target/release-build`, ...) only once nobody has
built into it for 14 days, and leaves alone any directory a running build or
dev app is using. `--keep` and `--idle-days` change those two numbers.

## Branches and worktrees

Work on a branch off `main`. TerminalX is built with worktrees and it is a
pleasant way to develop it too:

```sh
git worktree add ../raccoon-wt/my-change -b feat/my-change main
```

Keep a change to one topic. If a change is large, land it as a sequence of
commits that each leave the app runnable.

## Commits and pull requests

- Imperative summary line, no type prefix, no scope, no trailing period —
  "Close a turn once, not once per closer".
- A short body saying *why*, in prose. What changed is in the diff; the body is
  for the reason, the constraint, or the thing that surprised you.
- **No trailers.** No `Co-Authored-By`, no generated-with lines, nothing after
  the body.
- One commit per runnable change. `pnpm tauri:dev` should start on every commit
  in the branch.
- The pull request description is the same shape: what problem, what approach,
  how you verified it. Say which of the four checks you ran and on what.

## No mock data, no simplified stand-ins

A pull request must not add placeholder data, fake fixtures standing in for a
real code path, or a "simplified version" of a feature meant to be filled in
later. Test fixtures captured from a real CLI are fine and are how the harness
tests work. Something that merely looks like it works is not.

## Adding a harness

A harness is one agent CLI. They live in `src-tauri/src/harness/`:

- `claude/` and `codex/` are **PTY-first**: the tab *is* the interactive CLI
  running in a PTY, the chat is a projection of the transcript it writes, and
  status and permission cards come from its hooks. `tui.rs` holds what the two
  have in common. Read [docs/PTY-FIRST.md](docs/PTY-FIRST.md) before touching
  either.
- `acp/` and `opencode/` are **headless**: a peer driven over a pipe, where
  each inbound line becomes a list of `Action`s the session manager applies.
  That shape is testable on fixtures but hands a tab off when you switch to
  the terminal view, which is why it is no longer what TerminalX offers.

Which harnesses the UI offers is decided in exactly one place —
`HIDDEN_HARNESSES` in `src-tauri/src/harness/mod.rs`. A hidden harness is not
deleted: its adapter, its models, and any tab already running on it keep
working. Adding a harness means a parser and a mapper onto the normalized
`AgentEvent` stream in `src-tauri/src/events.rs` (with its TypeScript twin in
`src/types/events.ts`) — the UI and the on-disk log never see a raw protocol.

## Design docs

`docs/` is the place to look before a large change, and the place to write when
you make one:

- [docs/PLAN.md](docs/PLAN.md) — the build plan, its principles, and what each
  checkpoint delivered.
- [docs/PTY-FIRST.md](docs/PTY-FIRST.md) — why a tab is one process, and how
  the chat, the terminal view, the transcript and the hooks fit together.
- [docs/TERMINAL-PERFORMANCE.md](docs/TERMINAL-PERFORMANCE.md) — how terminal
  speed and memory are measured, the benchmark, and the current numbers.
- [docs/RELEASING.md](docs/RELEASING.md) — dev vs release builds, signing, the
  updater feed, and the macOS entitlement traps.
- [docs/COMPUTER-USE.md](docs/COMPUTER-USE.md) — how agents drive desktop
  apps: the helper app that owns the permissions, the provider, and the CLI.

## Reporting bugs and security issues

Open a GitHub issue for a bug. Include your operating system and its version,
which agent CLI and version, and what the tab was doing — attach the relevant
part of `~/.raccoon/sessions/<id>.jsonl` if you can share it.

For anything with a security impact, do **not** open a public issue. Email
dudhatparesh@gmail.com — the full policy, including scope and the disclosure
window, is in [SECURITY.md](SECURITY.md).

## Code of conduct

Participation is covered by [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
Contributions are licensed under the [MIT License](LICENSE).
