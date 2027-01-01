<p align="center">
  <img src="src-tauri/icons/128x128.png" width="80" height="80" alt="TerminalX app icon" />
</p>

<h1 align="center">TerminalX</h1>

<p align="center"><strong>A desktop workbench for the coding agents you already have.</strong></p>

<p align="center">
  <a href="https://github.com/terminalx-ai/terminalx/releases/latest"><img src="https://img.shields.io/github/v/release/terminalx-ai/terminalx?style=flat&label=release" alt="Latest release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/macOS%20%7C%20Windows%20%7C%20Linux-download-black?style=flat" alt="macOS, Windows, and Linux downloads" />
  <a href="https://github.com/terminalx-ai/terminalx/stargazers"><img src="https://img.shields.io/github/stars/terminalx-ai/terminalx?style=flat&logo=github" alt="GitHub stars" /></a>
</p>

<p align="center">
  <a href="https://github.com/terminalx-ai/terminalx/releases/latest/download/TerminalX-latest-aarch64.dmg"><strong>Download for macOS</strong></a> ·
  <a href="#install">Install</a> ·
  <a href="#supported-agents">Agents</a> ·
  <a href="#documentation">Docs</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme-hero-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/readme-hero-light.png" />
    <img src="docs/assets/readme-hero-dark.png" width="960" alt="TerminalX with three projects in the sidebar, a Claude Code session opening a pull request, and the right panel listing Changes, Files, Terminal, Browser, Simulator, Swarm and Plugins" />
  </picture>
</p>

<p align="center"><sub>Run sessions in isolated git worktrees. Claude Code, Codex, and Gemini CLI work side by side across projects.</sub></p>

TerminalX runs Claude Code, Codex, and 22 other agent CLIs on your own subscriptions inside one native app. Sessions can run in isolated git worktrees (or in your project's shared checkout), so agents work in parallel without touching each other's files — from issue to chat, diff review, and pull request in one window.

## What you get

- **Your subscriptions, every agent.** Drives the CLIs you already pay for — no resold tokens, no lock-in. 24 agents built in plus any [ACP](https://agentclientprotocol.com) agent, with structured chat, pre-warmed standby sessions, **Lead + Sidekick dual-model loadouts** (route routine read-only subtasks to a fast or local model while saving frontier quota), five [permission modes](docs/PERMISSION-MODES.md), undo/rewind, and local macOS voice dictation (Apple Speech or optional on-device ONNX models).
- **Parallel worktrees, zero collisions.** Run sessions in isolated git worktrees with optional [setup scripts](docs/WORKSPACE-SETUP.md), or work directly in your shared checkout. Track all projects from the Agent Dashboard, split up to four panes, preserve live sessions across restarts via **zero-downtime structured handover**, schedule automations with deterministic zero-LLM pre-filters and taint-gated external triggers, or use **Swarm Mode** to fan tasks across collaborating worker agents.
- **Issues to verified pull requests.** Start sessions from GitHub, Linear, or Jira issues; inspect diffs in **Semantic Review Guide View** (logical grouping, move/copy detection, and Bug Catcher with 1-click session autofix); run **1-Click Verify & Record PR** in an isolated standalone commit clone with redacted verification reports; and merge when ready.
- **Security, sandboxing & secret hygiene.** Native OS sandboxing (`sandbox-exec` on macOS, bubblewrap and seccomp on Linux), a centralized **MCP Gateway** with per-session tokens and approval gating, chat-approved 1Password (`op://`) secret injection, background computer-use safeguards (per-window leases, HID quiet gate, secure-field redaction), and tree-fingerprinted project transfers with anti-clobber protection and secret-scrubbed session artifacts.
- **Tools built for agents.** In-app browser (with click-to-attach DOM/React source), iOS/Android simulators, cross-platform computer use, a first-party CLI (`terminalx` / `tnx`), built-in MCP server, and plugin marketplace.
- **Drive it from ChatGPT, Claude, Grok Bot or Cursor.** ⌘K, `mcp`, Return: the app you pick can start agents here, follow them and bring back what they say. Apps on this computer connect directly, with nothing on the network; apps on the web sign in, and you let each one in by pressing the number its page shows.
- **Run anywhere, reply from your phone.** Pair a Mac, Windows PC, [headless Linux server](docs/HEADLESS-SERVER.md) over SSH, or TerminalX Cloud workspace via the background runtime (`terminalx-serve`), and track or approve live runs from the [iOS/Android companion](mobile/README.md) with iOS Live Activities and Android ongoing notifications.
- **Private, native, and open.** Built with Tauri, Rust, and React under the MIT license. Zero telemetry, zero analytics, everything local works signed out, and backed by an [open reproducible benchmark suite](bench/README.md).

See [CHANGELOG.md](CHANGELOG.md) for the full release history.

## Where your agents run

Use the coding agents and subscriptions you already have. Choose where each session runs and follow its progress from your desktop or phone:

| Run on | How it works |
| --- | --- |
| **Your computer** | Run installed agent CLIs across isolated git worktrees or your shared checkout, review diffs, and use the in-app browser, simulators, and computer-use tools. Local features work without a TerminalX account. |
| **Your server (SSH)** | Connect a supported Linux or Apple Silicon Mac host over SSH. TerminalX installs the background runtime, pairs the machine with automatic multi-route failover, and supports tree-fingerprinted, anti-clobber bidirectional project transfer. |
| **TerminalX Cloud** | Start a managed cloud workspace with an interactive Linux desktop, end-to-end encrypted remote connections, encrypted command queues, and transcript checkpoints. Compute availability depends on your organization and plan. |
| **Your phone** | Review diffs, monitor swarms, track live progress via iOS Live Activities / Android ongoing notifications, answer questions, and approve agent requests from the iOS (TestFlight) or Android companion while sessions keep running on the connected host. |

### Desktop availability

| Platform | Download |
| --- | --- |
| **macOS (Apple Silicon)** | [`TerminalX-latest-aarch64.dmg`](https://github.com/terminalx-ai/terminalx/releases/latest/download/TerminalX-latest-aarch64.dmg) (signed & notarized) |
| **Windows (x64)** | [`TerminalX-latest-x64-setup.exe`](https://github.com/terminalx-ai/terminalx/releases/latest/download/TerminalX-latest-x64-setup.exe) |
| **Linux (Ubuntu / Debian)** | [`TerminalX-latest-amd64.deb`](https://github.com/terminalx-ai/terminalx/releases/latest/download/TerminalX-latest-amd64.deb) · [`AppImage`](https://github.com/terminalx-ai/terminalx/releases/latest/download/TerminalX-latest-amd64.AppImage) · [`rpm`](https://github.com/terminalx-ai/terminalx/releases/latest/download/TerminalX-latest-x86_64.rpm) |

See [Machines](docs/MACHINES-GUIDE.md), [Headless server](docs/HEADLESS-SERVER.md), [Phone companion](mobile/README.md), and [Privacy](docs/PRIVACY.md) for setup and security details.

## Supported agents

24 agents are built in with readiness checks and install hints:

<p>
  <kbd>Claude Code</kbd> <kbd>Codex</kbd> <kbd>OpenCode</kbd>
  <kbd>Antigravity</kbd> <kbd>Cursor</kbd> <kbd>Gemini CLI</kbd>
  <kbd>GitHub Copilot</kbd> <kbd>Grok Build</kbd> <kbd>Pi</kbd> <kbd>omp</kbd>
  <kbd>Kiro</kbd> <kbd>Hermes Agent</kbd> <kbd>Goose</kbd> <kbd>Cline</kbd>
  <kbd>Devin</kbd> <kbd>Kimi</kbd> <kbd>Kilo Code</kbd> <kbd>Qwen Code</kbd>
  <kbd>Droid</kbd> <kbd>Auggie</kbd> <kbd>MiMo</kbd> <kbd>CodeBuddy</kbd>
  <kbd>dsh</kbd> <kbd>fx</kbd>
</p>

Claude Code, Codex, and OpenCode run on native engines, Pi runs on a dedicated RPC driver, and the rest run over [ACP](https://agentclientprotocol.com). Add any other ACP agent via the registry or command in **Settings → Agents** (enable **Settings → Experimental → Custom ACP agents**).

## Install

### macOS (Apple Silicon)

[Download `TerminalX-latest-aarch64.dmg`](https://github.com/terminalx-ai/terminalx/releases/latest/download/TerminalX-latest-aarch64.dmg) and drag TerminalX to Applications (all builds and `SHA256SUMS` are on [Releases](https://github.com/terminalx-ai/terminalx/releases)). You also need at least one installed, signed-in agent CLI such as `claude` or `codex`.

<details>
<summary>Verify macOS signature</summary>

The app and `.dmg` are Developer ID signed, Apple notarized, and stapled. Both commands below should report `accepted` and `source=Notarized Developer ID`:

```sh
spctl -a -vv -t open --context context:primary-signature TerminalX-latest-aarch64.dmg
spctl -a -vv /Applications/TerminalX.app
```

</details>

### Headless server (Linux / macOS)

Run the TerminalX runtime on a remote server and drive it from your desktop:

```sh
curl -fsSL https://terminalx.ai/install.sh | sh
```

See [docs/HEADLESS-SERVER.md](docs/HEADLESS-SERVER.md) for requirements and pairing.

### Windows & Linux

Prebuilt installers and packages are published on [Releases](https://github.com/terminalx-ai/terminalx/releases) with `SHA256SUMS` and updater signatures:

- **Windows (x64):** [Download `TerminalX-latest-x64-setup.exe`](https://github.com/terminalx-ai/terminalx/releases/latest/download/TerminalX-latest-x64-setup.exe)
- **Ubuntu / Debian (amd64):** [Download `TerminalX-latest-amd64.deb`](https://github.com/terminalx-ai/terminalx/releases/latest/download/TerminalX-latest-amd64.deb)
- **Linux portable / Fedora / RHEL:** [Download `TerminalX-latest-amd64.AppImage`](https://github.com/terminalx-ai/terminalx/releases/latest/download/TerminalX-latest-amd64.AppImage) or [`TerminalX-latest-x86_64.rpm`](https://github.com/terminalx-ai/terminalx/releases/latest/download/TerminalX-latest-x86_64.rpm)

<details>
<summary>Build from source (Windows & Linux)</summary>

**Prerequisites:** Rust via `rustup` (uses `rust-toolchain.toml`), Node 24+ (`.nvmrc`), and `pnpm` (`corepack enable`).
- **Windows:** Visual Studio Build Tools (C++ workload), WebView2 runtime, and Git for Windows (`sh.exe`).
- **Linux (Debian/Ubuntu):** `libwebkit2gtk-4.1-dev`, `libappindicator3-dev`, `librsvg2-dev`, `libasound2-dev`, `patchelf`, `clang`, `cmake`, `rpm`, `file`, and `xdg-utils`.

In a POSIX shell (Git Bash on Windows):

```sh
pnpm install
# Windows (.exe installer)
pnpm tauri build --bundles nsis --config '{"bundle":{"createUpdaterArtifacts":false}}'
# Linux (AppImage, .deb, .rpm)
pnpm tauri build --bundles appimage,deb,rpm --config '{"bundle":{"createUpdaterArtifacts":false}}'
```

Packages are written to `src-tauri/target/release/bundle/`. On Linux, the global quick-chat shortcut and computer-use screenshots require X11.

</details>

## Privacy

TerminalX has **no telemetry, no analytics, and no crash reporting**. Signed out, it makes zero account, directory, or relay requests, and your agents talk directly to their providers under your own credentials. Every optional outbound connection and file written outside your repo is listed in [docs/PRIVACY.md](docs/PRIVACY.md); **Data privacy mode** (Settings → Account) blocks all optional network calls.

## Documentation

| Guide | What it covers |
| --- | --- |
| [Machines](docs/MACHINES-GUIDE.md) | Pairing other computers and working on them |
| [Headless server](docs/HEADLESS-SERVER.md) | Installing and pairing the runtime on a server |
| [Permission modes](docs/PERMISSION-MODES.md) | The five modes and exact CLI flags each one sets |
| [Workspace setup](docs/WORKSPACE-SETUP.md) | Setup scripts for new worktrees |
| [Privacy and data](docs/PRIVACY.md) | Every outbound connection and file written outside your repo |
| [Releasing](docs/RELEASING.md) | Dev/release builds, signing, and the update feed |
| [Phone companion](mobile/README.md) | Building the iOS and Android companion |
| [Benchmarks](bench/README.md) | Open reproducible cold-start, memory, first-word, diff-render, and survival benchmarks |
| [Changelog](CHANGELOG.md) | Release-by-release history |

## Development

```sh
pnpm install
pnpm tauri:dev
```

Isolate dev state with `TERMINALX_HOME=~/.terminalx-dev pnpm tauri:dev`. See [CONTRIBUTING.md](CONTRIBUTING.md) for required checks and commit conventions, and [SECURITY.md](SECURITY.md) to report a vulnerability privately.

## Acknowledgements

TerminalX builds on [Tauri](https://tauri.app), [React](https://react.dev), and [xterm.js](https://xtermjs.org), carries forward the workflow and artwork of [TerminalX Legacy](https://github.com/dudhatparesh/terminalx-app-v3), and incorporates patterns and code adapted from these open-source projects (full copyright notices and licenses in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)):

- **[Orca](https://github.com/stablyai/orca)** *(MIT)* — ACP dialect registry, pooled Codex server, provider relay, terminal handover/emulator, pane/side-chat ergonomics, and mobile architecture.
- **[MonoCode](https://github.com/hardbeat920/monocode)** *(MIT)* — OAuth-safe process isolation, `SSH_ASKPASS` broker, headless CLI login, Pi RPC driver, native notifications, and directional pane focus.
- **[T3 Code](https://github.com/pingdotgg/t3code)** *(MIT)* — runtime request recovery, provider adapter and output-hub patterns, SSH fleet failover, composer chips/stashes, and notification timing.
- **[Paseo](https://github.com/getpaseo/paseo)** *(Apache-2.0)* — presence-aware notification routing, 60 Hz paced text reveal, 3-lane Git concurrency limiting, local-first voice patterns, and ACP agents.

Also inspired by the tools that shaped this category: [Conductor](https://conductor.build), [Paradev](https://github.com/superset-sh/superset) (formerly Superset), [Cursor](https://cursor.com), and [Dray](https://www.drayhq.com).

## License

MIT — see [LICENSE](LICENSE) and [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md). Provider and connector names and marks are trademarks of their respective owners.
