<p align="center">
  <img src="src-tauri/icons/128x128.png" width="80" height="80" alt="TerminalX app icon" />
</p>

<h1 align="center">TerminalX</h1>

<p align="center"><strong>A desktop workbench for the coding agents you already have.</strong></p>

<p align="center">
  <a href="https://github.com/terminalx-ai/terminalx/releases/latest"><img src="https://img.shields.io/github/v/release/terminalx-ai/terminalx?style=flat&label=release" alt="Latest release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/macOS-download-black?style=flat&logo=apple" alt="macOS download" />
  <img src="https://img.shields.io/badge/Windows%20%7C%20Linux-build%20from%20source-555?style=flat" alt="Windows and Linux: build from source" />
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
    <img src="docs/assets/readme-hero-dark.png" width="960" alt="TerminalX with three projects in the sidebar, a Claude Code session that added coupon codes to a checkout and is now opening a pull request, and the right panel listing Changes, Files, Terminal, Browser, Simulator, Swarm and Plugins" />
  </picture>
</p>

<p align="center"><sub>Every session is its own worktree. Claude Code, Codex and Gemini CLI work side by side across three projects.</sub></p>

TerminalX runs Claude Code, Codex and 22 other agent CLIs on your machine and
gives them one native app. Every session is its own git worktree, so agents
work in parallel without touching each other's files. Start a task from an
issue, watch it in chat, step into a terminal, review the diff and open the
pull request without leaving the window.

## Why TerminalX

- **Your subscriptions, not ours.** TerminalX brings no compute and resells no
  tokens. It drives the `claude`, `codex` and other CLIs you are already
  signed in to.
- **Every agent in one place.** 24 agents are built in, and any agent that
  speaks the [Agent Client Protocol](https://agentclientprotocol.com) can be
  added.
- **One worktree per session.** Parallel agents never collide; finishing a
  session offers to remove its checkout, and deletion is guarded by unpushed
  commits and open pull requests.
- **Run it anywhere.** This Mac, a paired Windows PC, a headless Linux server
  over SSH, or a TerminalX Cloud workspace, all in the same sidebar.
- **Private by default.** No telemetry, no analytics, no crash reporting.
  Accounts are optional, and everything local works signed out.
- **Native and fast.** Tauri, Rust and React. One signed app with a
  background runtime that hands running sessions over in place when it updates.
- **Open source.** MIT licensed.

## Features

### Agents and chat

- **Structured chat engine** for Claude Code (stream-json), Codex (a pooled
  app-server) and ACP agents, with recovery of a reply that was cut off and a
  stall watchdog.
- **Permission cards** in the chat, five [permission modes](docs/PERMISSION-MODES.md)
  mapped onto each CLI's own flags, and plans approved from a plan card.
- **A composer that never hides**: `@` file mentions, `/` slash commands with
  their own icons, images by drop or paste, model search and favourites, and
  follow-ups queued while a turn runs.
- **Undo, edit and rewind**: undo to any point with a file-diff preview first,
  edit a sent message inline, and rewind for every agent.
- **Voice**: dictation on macOS (hold Right ⌥, or ⇧⌘D) with Apple's on-device
  recogniser or optional local models (Parakeet, Nemotron, Canary, Whisper),
  and Voice Mode for hands-free conversation. Audio never leaves the machine.
- **Quick chats need no project**: a floating chat window opens from any app
  with ⌥⇧Space for a question or a one-off command, and moves into a
  project when it turns into real work.

### Parallel work and orchestration

- **Agent dashboard** (⌘1): every session across every project in three
  columns — needs you, working, done — with search, filters and keyboard
  navigation.
- **Swarm Mode**: a coordinator agent splits a task across worker agents that
  share a live message board, `@mention` each other and report back.
- **Up to four panes** side by side, each keeping its width.
- **Automations**: scheduled prompts on any repository, with run timeouts and
  Linear-aware templates.
- **Bots** *(experimental)*: Slack and Telegram bots that start and follow
  sessions for you.

### Code, git and review

- **Issues from GitHub and Linear** (⌘I): start a session on an issue and
  TerminalX opens the pull request, has a second session review it, takes the
  findings back, and stops at *Ready to merge* unless you allow merging.
  Jira and GitLab are behind Settings → Experimental.
- **Turn-scoped review**: the last turn's diff or the whole session's, with
  repository status, history and pull requests in the right panel.
- **File explorer** (⌥⌘4) with git status badges, **editor tabs** with a
  gutter against HEAD and Markdown preview, ⌘P quick open and ⇧⌘F search.
- **Full-height shell tabs** (⌘J) whose processes, scrollback and working
  directories survive tab and session switches.
- **Workspace setup scripts** that prepare every new worktree, with live
  output, Stop and Rerun. See [docs/WORKSPACE-SETUP.md](docs/WORKSPACE-SETUP.md).

### Tools for your agents

- **Built-in browser**: agents navigate, click and screenshot, and you can
  pick a page element or a rendered React component and attach its source to
  the chat.
- **iOS and Android simulator dock** beside the agent, which can tap, type and
  check its own work.
- **Computer use**: `terminalx computer …` gives agents accessibility
  snapshots, screenshots, clicks and typing on macOS 14+, Linux (AT-SPI) and
  Windows (UI Automation).
- **Built-in MCP server**: agents list projects and sessions, and can create,
  prompt and archive sessions when you allow it.
- **Plugins**: a marketplace in the Plugins view, including Google Workspace
  (Docs, Sheets, Slides, Drive, Calendar, Gmail), plus skills installed from
  any Git repository.
- **1Password secrets**: an agent asks for an `op://` secret and you approve it
  in the chat.

### Machines, cloud and phone

- **Machines**: pair a Mac, a Windows PC or a headless Linux server, or add one
  from `~/.ssh/config` in a click; TerminalX deploys its runtime there. Chat,
  approvals, terminals, files and git run on that computer. See the
  [Machines guide](docs/MACHINES-GUIDE.md) and
  [headless server guide](docs/HEADLESS-SERVER.md).
- **A background runtime** (`terminalx-serve`) owns the sessions and hands
  them over in place when it updates.
- **TerminalX Cloud workspaces** for organizations where they are enabled,
  attached through an end-to-end encrypted relay.
- **Phone companion** for iPhone and Android (built from source today; see
  [mobile/README.md](mobile/README.md)): get notified when an agent needs
  you, approve, reply and review diffs.

### And the rest

- **A first-party CLI**: `terminalx` (or `tnx`) drives projects, sessions,
  tabs, transcripts, permission cards, worktrees and issues through the
  running app's authenticated control socket.
- **Usage at a glance**: Claude, Codex and Antigravity limits and when they
  reset.
- **Shortcuts you can change** in Settings → Shortcuts. Shortcuts here are
  the macOS defaults; on Windows and Linux ⌘ is Ctrl and ⌥ is Alt.
- **Notifications graded by attention** with click-to-focus, Onyx light and
  dark themes, nine code themes, and a pixel raccoon that potters about while you wait.

The [changelog](CHANGELOG.md) is the full list; the app renders it in
Settings → About.

## Supported agents

Built in, offered in the agent picker and in Settings → Agents, with
readiness checks and install hints for each:

<p>
  <kbd>Claude Code</kbd> <kbd>Codex</kbd> <kbd>OpenCode</kbd>
  <kbd>Antigravity</kbd> <kbd>Cursor</kbd> <kbd>Gemini CLI</kbd>
  <kbd>GitHub Copilot</kbd> <kbd>Grok Build</kbd> <kbd>Pi</kbd> <kbd>omp</kbd>
  <kbd>Kiro</kbd> <kbd>Hermes Agent</kbd> <kbd>Goose</kbd> <kbd>Cline</kbd>
  <kbd>Devin</kbd> <kbd>Kimi</kbd> <kbd>Kilo Code</kbd> <kbd>Qwen Code</kbd>
  <kbd>Droid</kbd> <kbd>Auggie</kbd> <kbd>MiMo</kbd> <kbd>CodeBuddy</kbd>
  <kbd>dsh</kbd> <kbd>fx</kbd>
</p>

Claude Code, Codex and OpenCode have their own engines; the rest run over
ACP. To add another ACP agent, browse the ACP registry or enter its command
in Settings → Agents after turning on Settings → Experimental → Custom ACP
agents.

## Install

### macOS

[Download TerminalX for macOS](https://github.com/terminalx-ai/terminalx/releases/latest/download/TerminalX-latest-aarch64.dmg)
(Apple silicon). Open the `.dmg` and drag TerminalX to Applications. Each
release is also on the [Releases page](https://github.com/terminalx-ai/terminalx/releases)
with a `SHA256SUMS` file.

You also need at least one agent CLI installed and signed in, for example
`claude` or `codex`. TerminalX runs them; it does not replace them.

The app and disk image are signed with a Developer ID certificate, notarized
by Apple and stapled. To check a download yourself:

```sh
spctl -a -vv -t open --context context:primary-signature TerminalX-latest-aarch64.dmg
spctl -a -vv /Applications/TerminalX.app
```

Both should say `accepted` and `source=Notarized Developer ID`. Once installed,
updates are signed, verified against a key compiled into the app, and install
only when you press Install.

### Headless server

Run the TerminalX runtime on a Linux server or an unattended Mac and drive it
from TerminalX on your own computer:

```sh
curl -fsSL https://terminalx.ai/install.sh | sh
```

See [docs/HEADLESS-SERVER.md](docs/HEADLESS-SERVER.md) for requirements and
pairing.

### Windows and Linux

No Windows or Linux build is published yet, so build TerminalX from source.
You need:

- **Rust** through `rustup`, which installs the toolchain `rust-toolchain.toml`
  names on the first build.
- **Node** 24 or newer (`.nvmrc`) and **pnpm** (`corepack enable`).
- **On Windows**: the Visual Studio Build Tools with the C++ workload, the
  WebView2 runtime (part of Windows 11), and **Git for Windows**, whose
  `sh.exe` runs setup, archive and action scripts.
- **On Linux**, as Debian and Ubuntu name the packages: `libwebkit2gtk-4.1-dev`,
  `libappindicator3-dev`, `librsvg2-dev`, `libasound2-dev`, `patchelf`, `clang`,
  `cmake`, `rpm`, `file` and `xdg-utils`. The release workflow builds on
  Ubuntu 22.04 with these.

Then, in a POSIX shell (Git Bash on Windows):

```sh
pnpm install
# Windows: an installer
pnpm tauri build --bundles nsis --config '{"bundle":{"createUpdaterArtifacts":false}}'
# Linux: an AppImage, a .deb and a .rpm
pnpm tauri build --bundles appimage,deb,rpm --config '{"bundle":{"createUpdaterArtifacts":false}}'
```

The `--config` override skips the signed update archives, which need the
release signing key. The results are in `src-tauri/target/release/bundle/`:
`nsis/` holds a `-setup.exe` that installs TerminalX for your user only, and
`appimage/`, `deb/` and `rpm/` hold the Linux packages. Releases carry no
Windows or Linux update yet, so build again to update. On Linux the
system-wide quick-chat shortcut and computer-use screenshots need X11.

## Private by default

TerminalX has **no telemetry, no analytics and no crash reporting**. Signed
out, it makes no account, directory or relay request. Your agents talk to
Anthropic, OpenAI and the rest under your own login; TerminalX does not proxy,
inspect or re-send that traffic.

Everything else it may contact — the optional account, relay and cloud API,
GitHub and Linear through your own credentials, usage checks, model
downloads, and the update feed — is listed host by host, with when and what
it carries, in [docs/PRIVACY.md](docs/PRIVACY.md). **Data privacy mode**
(Settings → Account) blocks all optional checks and remote connections.

The same page lists every file TerminalX writes outside your repository,
including the one key it sets in `~/.claude.json` and the managed Codex home
that leaves your `~/.codex` untouched.

## Documentation

| Guide | What it covers |
| --- | --- |
| [Machines](docs/MACHINES-GUIDE.md) | Pairing other computers and working on them |
| [Headless server](docs/HEADLESS-SERVER.md) | Installing and pairing the runtime on a server |
| [Permission modes](docs/PERMISSION-MODES.md) | The five modes and the exact CLI flags each one sets |
| [Workspace setup](docs/WORKSPACE-SETUP.md) | Setup scripts for new worktrees |
| [Privacy and data](docs/PRIVACY.md) | Every outbound connection and every file written outside your repo |
| [Releasing](docs/RELEASING.md) | Dev and release builds, signing and the update feed |
| [Phone app](mobile/README.md) | Building the iPhone and Android companion |
| [Changelog](CHANGELOG.md) | What has shipped, release by release |

## Development

```sh
pnpm install
pnpm tauri:dev
```

Use `TERMINALX_HOME=~/.raccoon-dev pnpm tauri:dev` to keep dev state apart
from an installed app. The checks a change must pass and the commit
conventions are in [CONTRIBUTING.md](CONTRIBUTING.md).

| Path | What lives there |
| --- | --- |
| `src/` | React 19 UI |
| `src-tauri/` | Rust app, background runtime (`terminalx-serve`), agent harnesses and CLI |
| `packages/` | Shared TypeScript packages, including the workspace RPC client |
| `mobile/` | Expo phone companion for iPhone and Android |
| `native/` | Computer-use helpers for macOS, Linux and Windows, and the launcher |
| `skills/`, `skill-guides/` | Agent skills TerminalX installs, such as `terminalx-cli` |
| `scripts/` | Build, release, WebKit fixture and repository-invariant scripts |

## Security

Found something? See [SECURITY.md](SECURITY.md). Please do not open a public
issue for a vulnerability.

## License

MIT. See [LICENSE](LICENSE), and [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)
for the licences of everything TerminalX bundles or links against. Provider
names are trademarks of their owners.

## Acknowledgements

TerminalX is the native successor to TerminalX Legacy, and it carries that
app's workflow and community forward.

It also exists because other people built this category first and built it
well. Each shaped how it thinks, and any of them may suit you better:

- [Conductor](https://conductor.build) — a workspace is a git worktree, and
  parallel agents each deserve their own.
- [MonoCode](https://github.com/hardbeat920/monocode) — a desktop UI over the
  agent CLIs you already have, rather than a service that resells them.
- [Orca](https://github.com/stablyai/orca) — terminals, editor, git and review
  gathered around the agents instead of beside them.
- [T3 Code](https://github.com/pingdotgg/t3code) — one fast interface for every
  agent, with performance treated as a feature.
- [Paseo](https://github.com/getpaseo/paseo) — one daemon behind every client,
  from desktop to phone.
- [Paradev](https://github.com/superset-sh/superset) (formerly Superset) —
  running many agents at once without ceremony, terminal first.
- [Cursor](https://cursor.com) — an agent conversation next to an editor and a
  diff, polished until it felt ordinary.
- [Dray](https://www.drayhq.com) — Claude Code and Codex together, with issues
  and pull requests where the work already is.

Built on [Tauri](https://tauri.app), [React](https://react.dev) and
[xterm.js](https://xtermjs.org), and it drives
[Claude Code](https://claude.com/claude-code),
[Codex](https://github.com/openai/codex) and every agent listed above.
