# TerminalX

TerminalX is a desktop workbench for the coding agents already installed
on your machine. Every session is its own git worktree, and a session holds tabs — each
tab an agent conversation against that same tree. A Claude Code or Codex tab
*is* the real interactive CLI, running in a PTY: the chat you read is a
projection of that one process, built from the transcript the CLI writes and
the hooks it runs, and ⇧⌘T flips between the chat and the terminal without
stopping anything or waiting for a turn to end. One process, two views. See
[docs/PTY-FIRST.md](docs/PTY-FIRST.md) for how that works and why.

TerminalX brings no compute of its own: it drives the `claude` and `codex` CLIs you are already logged into.

## What it does

- **Sessions are worktrees.** Creating a session creates a branch and a
  checkout under `.raccoon/worktrees/`; settling one offers to remove it, and
  deleting is guarded by unpushed commits and open pull requests.
- **Quick chats need no project.** A floating chat window opens from any app
  with a system-wide shortcut (⌥⇧Space, changeable) for a question or a
  one-off command. On Linux the system-wide shortcut works under X11 only.
  Each quick chat runs in a scratch folder of its own and is
  a full session; move it into a project when it turns into real work. See
  [docs/FLOATING-WINDOW.md](docs/FLOATING-WINDOW.md).
- **Chat and terminal are the same process.** Switch views mid-turn; nothing is
  resumed or reconciled.
- **Permission cards and status from the CLI's own hooks** — approvals asked in
  the chat, including an "ask every time" mode for Codex that covers every
  tool, with Codex's hooks installed in an app-managed home so your
  `~/.codex` is never edited.
- **A composer that never hides**: `@` file mentions, `/` slash commands,
  images by drop or paste, and follow-ups queued while a turn runs.
- **Computer use for agents**: `terminalx computer …` gives agents
  accessibility snapshots, window screenshots, clicks, typing, scrolling and
  drags through a signed helper on macOS 14+, AT-SPI on Linux, or UI Automation
  on Windows. Linux screenshots and hotkeys require X11; Windows cannot reach
  elevated windows from a non-elevated app.
  See [docs/COMPUTER-USE.md](docs/COMPUTER-USE.md).
- **Dictation** on macOS (hold Right ⌥, or ⇧⌘D) using the Mac's own on-device
  speech recognition, with optional local models (Parakeet, Nemotron, Canary,
  Whisper) downloaded on demand. Audio never leaves the machine.
- **Keyboard shortcuts you can change** in Settings → Shortcuts: click one,
  press the new keys, save. The shortcuts in this README are the macOS
  defaults. On Windows and Linux ⌘ is Ctrl and ⌥ is Alt, and a few defaults
  differ; Settings → Shortcuts shows the keys for your system.
- **Issues from GitHub and Linear** (⌘I): browse them, read them, and start a
  session on one — the worktree is named after the issue and the header links
  back. When the work is done TerminalX opens the pull request, has a second
  session review it, and takes the findings back to the first; it stops at
  *Ready to merge* unless you turn on merging for that issue
  ([docs/ISSUE-PIPELINE.md](docs/ISSUE-PIPELINE.md)).
- **File explorer** (⇧⌘E) with git status badges and Material icons, **editor
  tabs** with a gutter against HEAD and markdown preview, ⌘P quick open and
  ⇧⌘F project search.
- **Changes, git and pull requests** in the right panel: the last turn's diff
  or the whole session's, repository status and history, and PRs through the
  GitHub CLI.
- **Full-height shell tabs** (⌘J) beside agent conversations, whose processes,
  scrollback and working directories survive tab and session switches.
- **Agent dashboard** (⇧⌘A): every session across every project in three
  columns — needs you, working, done — with search, filters and keyboard
  navigation.
- **Projects and workspaces**: a projects rail with colours and logos, and
  every checkout — including worktrees made outside the app — listed with its
  sessions.
- **Machines**: pair with a Mac, a Windows PC or a headless Linux server in
  Settings → Machines. Its projects and sessions appear in your sidebar. Chat, approvals,
  terminals, files and git run on that computer. See
  [the Machines guide](docs/MACHINES-GUIDE.md).
- **A first-party command line interface**: `terminalx` (or `tnx`) drives
  projects, sessions, tabs, transcripts, permission cards, worktrees, issues
  and issue pipelines through the running app's authenticated control socket.
- **Notifications graded by attention** (banner, in-app notice, or just a
  tone), a Dock badge, four themes in light and dark, and a pixel raccoon that
  potters about while you wait.

## Workspace setup

Save a setup command in Settings → Repositories → your repository → Scripts,
for example `bun install`. This uses the local `scripts.setup` field in the
project store. Repository files, including `terminalx.json`, never supply
commands; committed or managed configuration with trust is deferred to PRO-136.

New worktrees run the saved command through the same private-file `/bin/sh`
runner as archive scripts (on Windows, Git for Windows' `sh.exe`),
independently of the login shell. Scripts receive
Settings environment variables and `TERMINALX_WORKSPACE_PATH`,
`TERMINALX_REPO_ROOT`, `TERMINALX_BRANCH`, and their owning `TERMINALX_SESSION_ID`.
Inherited agent attribution is removed. Setup is scheduled after worktree
creation: the file-copy step from #804 completes first when that dependency
is present. Agent tabs can start during setup; their first turn is not delayed
and may encounter files or dependencies that setup has not finished preparing.

At most two setup scripts run concurrently per runtime; additional attempts
queue. A run times out after 30 minutes. The terminal dock's **Setup** tab keeps
status and output, with **Stop** (including queued attempts) and **Rerun**.
The Scripts page also offers **Run setup now** for an existing worktree.
Rerun reads the current local setting, and queued work is cancelled if that
setting changes. Opening an existing checkout never runs setup automatically.

Failures offer **Show log** and **Ask agent to fix**, which attaches a bounded
log to a diagnostic prompt. Live terminal output retains up to 512 KiB; saved
logs and fix attachments use the most recent 32 KiB. Finished logs survive a
runtime restart; an interrupted attempt is stopped and requires an explicit
rerun. Clearing the local setup script disables it for new worktrees.

## What leaves your machine

TerminalX has **no telemetry, no analytics and no crash reporting**. An account
is optional: signed out, TerminalX makes no account, directory or relay request
and everything that worked locally before accounts still works. Once you choose
Sign in, the app keeps this computer discoverable to your own devices with a metadata
heartbeat and a persistent relay connection. It never uploads how you use the
app. The outbound connections are listed below (all optional checks and remote connections are blocked while **Data privacy mode** is on):

| To | When | Carrying |
| --- | --- | --- |
| TerminalX account | You press Sign in, a session is refreshed, or you sign out | PKCE authorization values and the account session credentials issued by `login.terminalx.ai`; no prompts, transcripts, files or workspace metadata |
| TerminalX machine directory | While you remain signed in: once when binding this computer, then a liveness heartbeat every 30 seconds | Host id, public key, binding generation, the editable machine name, platform, environment kind and pairing capability — no workspace, session, path, transcript, scrollback or device credential |
| TerminalX relay | While you remain signed in, and whenever a paired device connects or you open a cloud workspace | Account and host identifiers, public keys, routing ids, connection metadata and plaintext handshake keys; device credentials, RPC and terminal traffic are end-to-end encrypted |
| TerminalX cloud API | Signed in with an organization, when you open organization settings or cloud workspaces, or act on them | Organization, member, compute, provider-connection, GitHub App, workspace and diagnostics requests to `login.terminalx.ai` under `/v1/desktop/orgs/…`, authorized with your account session |
| GitHub | You open the Issues view or a PR panel, a session you started from an issue reports its work done, or you become eligible for the local star reminder | Uses your existing `gh` credentials. For an issue session it pushes the branch, opens the pull request, posts the review as a comment, reads the checks, and merges only if you turned that on for the issue. The reminder checks only whether you starred `terminalx-ai/raccoon`. It stars only when you press **Star on GitHub**; **Open GitHub** opens that repository in your system browser |
| Linear | You open the Issues view with a Linear key configured, or a session you started from a Linear issue has its pull request opened | A GraphQL query to `api.linear.app`, authorized with the key you pasted; for the pull request, one update that moves the issue to its team's review state |
| Anthropic usage | While the status bar shows usage and the window is on screen, at the **Usage auto-refresh interval** in Settings (one minute by default; Off leaves returning to the app, Refresh and window resets), and less often while Anthropic asks the app to wait | A GET to `api.anthropic.com/api/oauth/usage`, authorized with the OAuth token Claude Code already stores; no prompts, transcripts or files |
| OpenCode catalog & provider check | You open OpenCode provider settings without a local catalog cache (`models.dev`), or connect an API key in Settings | A plain GET to `models.dev/api.json` for the provider/model list, and a key-validation GET (without redirects) to the selected provider's HTTPS endpoint or local server |
| npm registry | You view installed agent CLI versions in Settings (cached for 6 hours) | A plain GET to `registry.npmjs.org/<package>/latest` to check whether a newer CLI release exists |
| Local VM bootstrap (GitHub Releases) | You explicitly set up or prepare a Local VM | Downloads pinned release binaries (`trycua/cua` Lume runtime and `openai/codex` CLI) from GitHub Releases over HTTPS |
| Slack / Telegram APIs | Only when you enable **Bots** and configure a Slack (`slack.com`) or Telegram (`api.telegram.org`) bot token | Bot messaging and update polling requests authorized with the bot token you configured |
| Hugging Face | You press Download on a transcription model | A plain GET for the weights, at a pinned revision |
| The update endpoint | 15 seconds after launch, every 4 hours while the app runs, and when you press "Check for updates"; never while **Data privacy mode** is on | The current version and your channel |

Some detail on each:

- **TerminalX account.** Sign-in opens the deployed TerminalX console in your
  default browser, returns through `terminalx://auth/callback` (or
  `terminalx-dev://auth/callback` in Dev), and exchanges the
  one-time code with `login.terminalx.ai`. Access and refresh tokens stay in the
  native process and are stored in the system's secret store under the app's own
  `com.terminalx.next.account` service (or the corresponding development app
  service); they are never written to TerminalX's files. The secret store is
  the macOS Keychain; on Windows, files sealed with DPAPI for your Windows
  account in an owner-only folder under `%LOCALAPPDATA%\TerminalX\secrets`;
  on Linux, the desktop's keyring through the Secret Service (GNOME Keyring,
  KWallet). Without a running keyring on Linux, nothing is stored and the
  app says what to do. The session refreshes near
  expiry, and sign-out clears the stored item before its best-effort logout call.
  Signing in also enables the directory and relay calls listed above. This uses
  services TerminalX must operate and pay for; an outage makes remote discovery
  or relay reachability unavailable, never local work.
- **Pairing and relay.** This computer has a stable Curve25519 identity only after
  sign-in or after you explicitly create a pairing code. Its private key and
  raw per-device credentials stay in the same secret store. On Windows and
  Linux the background runtime keeps its copy of the private key in a private
  file of its own. Account binding synchronizes
  machine authority, not terminal contents. Pairing codes are made locally.
  **TerminalX Relay** codes carry both a direct endpoint and a short-lived,
  single-use relay invite, so a nearby phone tries LAN/Tailscale first and can
  fall back to `relay.terminalx.ai` (a debug build never contacts it: its
  Relay is off unless `TERMINALX_DEV_RELAY_DIRECTOR_URL` names a loopback or
  HTTPS director); **LAN** codes contain no relay invite and
  require no account. Traffic after the pinned-key handshake uses end-to-end
  authenticated encryption on either path. Revoking a device removes its local
  authority and drops its live socket immediately.
- **Cloud workspaces and organizations.** Every organization and cloud
  workspace request goes to the same `login.terminalx.ai` API that signs you in
  (a debug build may point `TERMINALX_DEV_API_BASE_URL` at a loopback or HTTPS
  origin). Opening a cloud workspace attaches through the TerminalX relay:
  `relay.terminalx.ai` and the relay cell the API names in its attach answer.
  Connecting the organization's GitHub App opens its install page in your
  system browser; the app opens only `https://github.com` links from that flow.
- **Cloud diagnostics.** Organization owners and administrators see recent
  cloud operations, create/resume stage timings, connection counts and relay
  close reasons from a cloud project's "…" menu, a cloud session's location
  chip, or the default organization's page in Settings → Organizations,
  fetched from `/v1/desktop/orgs/:orgId/cloud-diagnostics` on the same API —
  no other host.
  The server checks the role in the organization the report is for.
  The server sends identifiers, states, codes and timings only. The last 50
  relay closes (4100–4104) this Mac met are kept in memory, never on disk;
  members see those but make no diagnostics request. The view and the export
  hold only the closes met in the organization they are for.
  **Export diagnostics…** writes a JSON file only where you choose and never
  uploads it; see [docs/ACCOUNTS.md](docs/ACCOUNTS.md#cloud-diagnostics-and-export)
  for exactly what it holds.
- **The agents themselves.** `claude` and `codex` talk to Anthropic and OpenAI
  the same way they do in your terminal, under your own login. TerminalX
  does not proxy, inspect or re-send any of it; it reads the transcript files
  the CLIs write on disk.
- **Claude usage.** Claude's status line is the live usage feed. When it omits
  a model-scoped limit, TerminalX reads the existing OAuth credential from
  the macOS Keychain item `Claude Code-credentials`, falling back to
  `~/.claude/.credentials.json` (the only place it reads on Windows and
  Linux), and makes the usage GET above. It never writes
  or refreshes credentials, never stores the token, and keeps usage results in
  memory only. Failures back off without clearing the last result.
- **Linear.** The API key is yours, entered in Settings → Integrations. It is
  stored in `$TERMINALX_HOME/settings.json` (default `~/.raccoon/settings.json`),
  which is written `0600` inside a `0700` directory. It is never sent anywhere
  but `https://api.linear.app/graphql`.
- **Model downloads.** Every transcription model in the catalogue is pinned to
  a Hugging Face commit revision, so a URL always names the same bytes, and the
  download is verified against a compiled-in SHA-256 before it is moved into
  place. A failed checksum leaves nothing behind. Nothing is downloaded until
  you ask for it.
- **The updater checks, but never installs by itself.** A release build asks
  the endpoint in `src-tauri/tauri.conf.json` for a newer version 15 seconds
  after launch and every 4 hours, and whenever you press "Check for updates" in
  Settings → About. **Data privacy mode** (Settings → Account) stops every
  check. Updates are signed and verified against a public key compiled into
  the app; nothing installs without you pressing Install.
- **Dictation stays local.** Apple's recogniser runs on-device where your
  language supports it, and the optional local models run entirely in-process.
  Audio never leaves the machine.

## What TerminalX touches outside your repo

Driving somebody else's CLI means writing a few things outside your checkout.
All of them, in full:

- **`~/.claude.json`** — Claude Code asks "do you trust this folder?" the first
  time it runs anywhere new, and every session worktree is somewhere new. That
  dialog would swallow your first prompt where you could not see it, so
  TerminalX sets `projects["<worktree>"].hasTrustDialogAccepted` for each worktree it
  creates, and changes nothing else in the file. It does nothing at all if the
  file does not exist yet — a first-ever run's dialog is yours to answer.
- **`$TERMINALX_HOME/codex`** — Codex reads hooks from `$CODEX_HOME/hooks.json`
  and only runs one whose hash is recorded in `$CODEX_HOME/config.toml`, so
  TerminalX needs a Codex home it owns. It builds one here and points
  `CODEX_HOME` at it for the tabs it launches. **Your `~/.codex` is never edited.** Instead
  the managed home *symlinks* to it: `auth.json`, `AGENTS.md`, `skills`,
  `prompts` and `plugins` are links, so you stay on the same account and a
  refreshed token lands in your own file.
- **`$TERMINALX_HOME/run/hooks-<pid>.sock`** — the unix socket one running
  TerminalX serves its own tabs on: the CLIs' hooks, and `terminalx` run inside
  a tab. Created `0600`, inside the `0700` `$TERMINALX_HOME` directory. Every
  running TerminalX has its own, so two on the same data directory (the
  installed app and a dev build, say) never take each other's tabs; one left
  by a crash is removed by the next launch. If the data directory's path is
  too long for a socket address, the socket goes in a private directory of
  the system temp dir instead.
- **`$TERMINALX_HOME/run/hooks.sock`** — the published socket, which is what
  `terminalx` in a normal shell dials. One running TerminalX answers on it at
  a time: the one holding `run/hooks.lock`. Another started beside it leaves
  the socket alone, and takes it over within seconds once the holder exits.
- **`$TERMINALX_HOME/run/control.token`** — the control credential of the
  TerminalX that holds the published socket, written `0600`. App-launched
  tabs receive their own launch's token and socket path in
  `TERMINALX_NEXT_TOKEN` and `TERMINALX_NEXT_SOCKET`; normal shells read the
  file without printing it.
- **`~/.local/bin/terminalx` and `~/.local/bin/tnx`** — symlinks to the
  app executable, only when you press Install under Settings → General.
- **On Windows** the sockets above are named pipes that only your account can
  open, and Install writes `terminalx.cmd` and `tnx.cmd` to `~/.local/bin`
  instead of links; see "Windows" in [docs/LOCAL-RUNTIME.md](docs/LOCAL-RUNTIME.md).
- **`~/.claude/skills/terminalx-cli` and
  `~/.agents/skills/terminalx-cli`** — the first-party discovery stub,
  only when you install it under Settings → Agents. Its full version-matched
  guide stays embedded in the binary.
- **`$TERMINALX_HOME`** itself (default `~/.raccoon`) — projects, the session
  index, transcripts, settings, downloaded models, the non-secret account mirror,
  and paired-device records containing credential hashes rather than credentials.
  Created `0700`; the account session, host private key and device credentials
  remain in the system's secret store described above (on Windows and Linux,
  the background runtime's copy of the host key is a private file).
- **`$TERMINALX_HOME/quick/<session id>/`** — the scratch folder of a quick
  chat: where its agents and terminals run when it has no project. It is
  removed when the chat is deleted, and after the retention period you set
  for idle quick chats (30 days by default).
- **`<repo>/.raccoon/worktrees/`** — inside your repository, but outside your
  working tree: the checkouts sessions run in.

## Permission modes

TerminalX's five modes are its own vocabulary; each maps onto flags the
two CLIs already have. This is the whole mapping:

| Mode | Claude Code | Codex |
| --- | --- | --- |
| **Plan** — read and plan only | `--permission-mode plan` | `-a on-request -s read-only` |
| **Ask every time** — every edit and command waits for you | `--permission-mode manual` | `-a on-request -s workspace-write`, plus a `PreToolUse` hook gate on *every* tool |
| **Auto** — routine actions approved, risky ones ask | `--permission-mode auto` | `-a on-request -s workspace-write` |
| **Accept edits** — edits go through, commands still ask | `--permission-mode acceptEdits` | `-a on-request -s workspace-write` |
| **Bypass** — nothing asks | `--permission-mode bypassPermissions` | `--dangerously-bypass-approvals-and-sandbox` |

Two things are worth knowing:

- **Codex has fewer knobs than Claude.** codex-cli 0.152 accepts only
  `on-request` or `never` for `-a`, so Auto and Accept edits land on the same
  pair as Ask every time. What separates Ask every time is not a flag:
  TerminalX gates every tool through the `PreToolUse` hook, which is the
  only way to be asked about a tool Codex would otherwise have run without asking.
- **Bypass means what it says** on both. No sandbox, no approvals, nothing
  asked. Use it only in a tree you would be happy to throw away.

The source of truth is `normalize_mode` in
`src-tauri/src/harness/claude/mod.rs` and `stance` / `asks_every_tool` in
`src-tauri/src/harness/codex/mod.rs`; both are covered by tests that assert
every mode names something the CLI will accept.

## Install

[Download TerminalX for macOS](https://github.com/terminalx-ai/terminalx/releases/latest/download/TerminalX-latest-aarch64.dmg)
(Apple silicon). The link always gets the newest release. Open the `.dmg` and
drag TerminalX to Applications. Each release is also on this repository's
[Releases page](https://github.com/terminalx-ai/terminalx/releases), with a
`SHA256SUMS` file. You will also need `claude` and/or `codex` installed and
logged in — TerminalX runs them, it does not replace them.

The app and the disk image are signed with a Developer ID certificate,
notarized by Apple and stapled, so TerminalX opens like any Mac app, with no
Gatekeeper warning. To check a download yourself:

```sh
spctl -a -vv -t open --context context:primary-signature TerminalX-latest-aarch64.dmg
spctl -a -vv /Applications/TerminalX.app
```

Both should say `accepted` and `source=Notarized Developer ID`. Releases have
been notarized since 0.2.27. Once you have installed a notarized version,
updates install themselves from within the app.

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
Windows or Linux update yet, so build again to update.

## Development

```sh
pnpm install
pnpm tauri:dev
```

The full setup, the four checks a change must pass, and the commit conventions
are in [CONTRIBUTING.md](CONTRIBUTING.md).

## Architecture

- [docs/PTY-FIRST.md](docs/PTY-FIRST.md) — one process per tab: the CLI, its
  transcript, its hooks, and the two views onto it.
- [docs/TABS-FOLLOW-TERMINAL.md](docs/TABS-FOLLOW-TERMINAL.md) — a tab is what
  runs in its terminal: an agent started or exited by hand, and how it is
  noticed and followed.
- [docs/PLAN.md](docs/PLAN.md) — the build plan and the principles the code is
  held to.
- [docs/RELEASING.md](docs/RELEASING.md) — dev and release builds, signing, and
  the update feed.
- [docs/ACCOUNTS.md](docs/ACCOUNTS.md) — the Phase 1 decision on optional
  accounts, device pairing and the cost of operating a service.
- [CHANGELOG.md](CHANGELOG.md) — what has shipped. The app renders it in the
  About tab.

## Security

Found something? See [SECURITY.md](SECURITY.md). Please do not open a public
issue for a vulnerability.

## License

MIT. See [LICENSE](LICENSE), and [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)
for the licences of everything TerminalX bundles or links against.

## Acknowledgements

TerminalX is the native successor to TerminalX Legacy. It carries forward the
app, its workflow, and its community while the new implementation grows toward
feature parity.

TerminalX also exists because other people built this category first and
built it well. Each of these shaped how it thinks, and any of them may suit you
better:

- [Conductor](https://conductor.build) — the idea that a workspace is a git
  worktree and that parallel agents each deserve their own.
- [MonoCode](https://www.usemono.dev) — a desktop UI over the agent CLIs you
  already have, rather than a service that resells them.
- [Cursor](https://cursor.com) — the shape of an agent conversation sitting
  next to an editor and a diff, and the polish that made it feel ordinary.
- [Orca](https://www.onorca.dev) — an agent development environment: terminals,
  editor, git and review gathered around the agents instead of beside them.
- [Superset](https://superset.sh) — running many agents at once without
  ceremony, and treating the terminal as a first-class surface rather than an
  escape hatch.
- [Dray](https://www.drayhq.com) — one app for Claude Code and Codex together,
  with issues and pull requests where the work already is.

Built on [Tauri](https://tauri.app), [React](https://react.dev) and
[xterm.js](https://xtermjs.org), and it drives
[Claude Code](https://claude.com/claude-code) and
[Codex](https://github.com/openai/codex).

`TERMINALX_HOME` is the canonical state-home variable. For a compatibility period, `RACCOON_HOME` is accepted only when `TERMINALX_HOME` is unset; if both are set, `TERMINALX_HOME` takes precedence. Existing installations continue using their selected directory without copying or exposing credentials.
