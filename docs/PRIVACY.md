# Privacy and data

Everything TerminalX sends off your computer, and every file it writes
outside your repository.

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
| TerminalX cloud push | While you remain signed in with a host identity, when an agent or run publishes a mobile notification | Metadata-only push trigger to `login.terminalx.ai` (`/v1/desktop/push/notify`) carrying `hostId`, `relayHostId`, `sessionId` (or a SHA-256 hash when non-opaque), optional `paneKey`, `eventKind`, and a sanitized short `hostLabel` for APNs/FCM delivery, plus optional per-device Curve25519 + AES-256-GCM encrypted preview ciphertexts (`encryptedPayloads`) that only the paired phone's Notification Service Extension can decrypt; never plaintext prompts, titles, bodies, transcripts or local paths |
| TerminalX cloud API | Signed in with an organization, when you open organization settings or cloud workspaces, or act on them | Organization, member, compute, provider-connection, GitHub App, workspace and diagnostics requests to `login.terminalx.ai` under `/v1/desktop/orgs/…`, authorized with your account session |
| TerminalX ticket claims | While you are signed in, and never in **Data privacy mode**: before an automation, or you from the Issues view, starts work on a GitHub issue; then hourly while that work is open, and once when it ends | To `login.terminalx.ai`: the repository name, the issue number and when it last changed, how the work ended, a random id of this installation and, if you share your work status with your team, this computer's name; no title, text or code. The name of a repository your organization has not connected is sent too, since only the server can tell; an automation then does not name it again for 15 minutes. Authorized with your account session, or with a key that opens only these requests and is kept in a private file while such an automation is on |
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
  uploads it.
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
  `CODEX_HOME` at it for the tabs it launches. **A tab never edits your `~/.codex`** (only
  Connect does, see the next point). Instead
  the managed home *symlinks* to it: `auth.json`, `AGENTS.md`, `skills`,
  `prompts` and `plugins` are links, so you stay on the same account and a
  refreshed token lands in your own file.
- **Another app's list of MCP servers** — only when you press Connect in "Use TerminalX in
  another app". It adds one entry named `terminalx` to the app you chose:
  `~/.codex/config.toml` for ChatGPT and Codex, `claude_desktop_config.json` for the Claude
  app, `~/.claude.json` for Claude Code, `~/.cursor/mcp.json` for Cursor. The rest of the
  file stays as it was, Disconnect takes the entry out again, and an entry of that name
  which TerminalX did not add is left alone. The app then starts `terminalx mcp --full` by
  itself; nothing listens on the network for it.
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
  instead of links.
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

`TERMINALX_HOME` is the canonical state-home variable. For a compatibility
period, `RACCOON_HOME` is accepted only when `TERMINALX_HOME` is unset; if both
are set, `TERMINALX_HOME` takes precedence. Existing installations continue
using their selected directory without copying or exposing credentials.
