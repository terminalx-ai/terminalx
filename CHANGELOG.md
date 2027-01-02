# TerminalX changelog

## 0.2.94

- Bots, teams & session reliability: unified cut-off turn continuation rules and finished remaining bot workflow gaps (#2320); kept signed-out agents in their team, unsent text in step, and unused chats free of false warnings (#2286); and finished front-desk review follow-ups (#2296).
- Desktop, runtime & PTY performance: scoped turn-end workspace refreshes to one worktree and avoided redundant cold-boot git scans (#2297, #2317); batched `CombinedDiffContents` reads via `git blob_bytes_batch` (#2314); cached bot item/handoff snapshots, remote worktree lookups, cloud mirror manifests, and sidebar branch rows (#2301, #2315, #2316, #2318); offloaded PTY detach snapshots asynchronously with single-copy scrollback framing (#2313); eliminated hot-path O(S^2)/O(N) store overhead, overview cache thrash, quota pace/rollout cache churn, and full JSONL scans (#2304, #2305, #2308, #2309, #2310, #2311); streamed open code fences directly and bounded Shiki highlight caches (#2299, #2307); and reused immutable `TranscriptReducer` item references (#2302).
- Mobile UX & performance: redesigned mobile fleet and usage screens (#2303), moved mobile cloud OAuth refresh to the background on cold boot (#2300), adopted linear-space Myers diff with virtualized split view in `DiffViewer` (#2306), dropped unsubscribed phone event broadcasts and fast-lane liveness probes (#2319), accelerated `sessionStatus`, mobile `chatRows`, and `mergeAgentEvents` (#2312), and kept mobile orphan sweeps off transcript payloads with bounded cache LRUs (#2298).
- Build & CI hygiene: symlinked repository root `node_modules` in `scripts/test_compiled_icons.py` so pnpm workspace `expo` shims resolve cleanly during macOS compiled icon verification (#2321).
- Mobile release: bumped mobile to `0.1.28` (build `32`), aligned across Android APK and iOS TestFlight.

## 0.2.93

- Attention UX & Dynamic Island: cleared stale **Needs you** tags, improved cross-device attention UX, and added scrolling and scroller hit refinements for the Dynamic Island (#2290).
- Bots & worktree hygiene: fixed bot chat composer options and narrow-window bot UI layout, hardened bot harness enforcement, accessibility, and list performance (#2291), and added automatic cleanup of stale no-PR, automation, and swarm worktrees with hardened safety guards (#2292).
- Windows process & test safety: ensured Windows ends only TerminalX-owned agents and helpers (never by PID alone), kept terminal PID tracking alive until child processes exit (#2287), and gated a Unix-only `session_follow_tests` test on `cfg(unix)` so Windows builds stay green (#2295).
- Build, release & runtime pipeline: optimized and hardened the Cargo release profile, release orchestrator, secret scanner, runtime signing/distribution, CI selectors, native build stamps, and native `--skip-tests` support (#2293).
- Mobile release: bumped mobile to `0.1.27` (build `31`), aligned across Android APK and iOS TestFlight.

## 0.2.92

- Computer-use engine & performance: added the SkyCUA real-time dual-path engine with fast `captureFrame` and `executeBatch` (#2285); batched macOS Accessibility IPC, top-down redaction, and GPU-scaled ScreenCaptureKit capture (#2281); eliminated Rust bridge mutex blocking, cold-start stalls, and sanitizer overhead (#2284); accelerated Linux and Windows computer-use providers with a persistent NDJSON worker and O(1) caches (#2283); eliminated UI polling and Docker CLI storms (#2282); and fixed computer-use Clippy lints (#2288).
- Front desk, typography & polish: unified front-desk session, merge, and notification handling across Home, Overview, Dynamic Island, and phone, refined typography roles, gutters, spacing, and the shared TerminalX mark across Home, phone, and menu bar, and kept controls usable at larger text sizes (#2279).
- Crash recovery, save safety & automations: hardened file saves, Git recovery, damaged session-list recovery, unsaved-editor guards, full-disk message handling, and notification/update flows (#2239), and fixed failing and disappearing build automations with manual precheck history, repeat guards, and isolated mobile polling (#2280).
- Mobile release: bumped mobile to `0.1.26` (build `30`), aligned across Android APK and iOS TestFlight.

## 0.2.91

- Dynamic Island & Live Activities: added a macOS session island beside the notch and unified iOS Live Activities to display active sessions with direct controls (#2276).
- Long chats, teams & session reliability: kept long sessions and teams consistent across disk-full errors, slow links, and newer tails (#2251), unified front-desk session state and phone responsiveness (#2245), auto-loaded older chat messages when scrolling up (#2248), resumed waiting messages after usage-limit resets with inline notice actions and set-aside chats (#2225), and added SSH host disconnect diagnostics and eval checks (#2263).
- Performance & startup speed: split heavy non-boot modules out of the desktop cold-boot bundle (#2264); accelerated streaming text, chat search, event prepending, session store deltas, sidebar folding, CommandPalette indexing, Myers word diffs, and thread-routed Codex dispatch (#2240, #2241, #2242, #2243, #2261, #2266, #2269); cached checkpoints, automations, issue pipelines, workspace ports, worktree lookups, PR associations, and per-day transcript costs (#2244, #2246, #2247, #2252, #2253, #2254, #2259, #2262, #2267, #2268, #2270, #2273, #2274, #2277); and pipelined remote RPCs, bounded tail reads, and remote git watchers (#2250, #2256, #2257, #2258, #2271).
- Mobile & release security: shared phone sync caches across reconnects (#2249), sped up mobile streaming chat and terminal replay (#2265), sharded AsyncStorage offline caches and virtualized CheckLogTab (#2272), required verified release APK signing before publication (#2260), updated `ws` to 8.23.4 (#2255), improved CI speed (#2275), and bumped mobile to `0.1.25` (build `29`), aligned across Android APK and iOS TestFlight.

## 0.2.90

- Software factory & cloud delegation: added software factory upgrades across desktop, headless runtime, and mobile (#2228), supported Codex Cloud and Claude Cloud chat delegation across local, Cloud VM, and SSH hosts (#2230), and connected ChatGPT, Claude, Grok Bot, and Cursor from one dialog while keeping full-control MCP servers scoped to external apps (#2221, #2227).
- Bots, swarms & command guards: hardened shell command and bot credential guards to parse folder changes, redirections, calculations, case patterns, brace expansions, and handed-on commands across shells (#2229, #2236); fixed stuck bot progress, Done Means layout, narrow bot pages, and Windows bot launches (#2216, #2217, #2223, #2237); and chunked remote swarm wakes under the 48 KB relay limit while letting Auto target Windows computers and notifying parent agents when restarts cut off workers (#2218, #2224, #2233).
- Sessions, runtime & UI polish: fixed unread state on closed sessions, remote new-session composers, locked Keychain reads, and remote root permission handling (#2214, #2220, #2231, #2237); restored chat timestamps, model shortcuts, and the usage status bar (#2219); delivered runtime performance improvements (#2222); and removed unnecessary UI borders while keeping Machines names readable in narrow windows (#2232, #2234, #2235).
- Mobile release: enabled switching Autopilot on from the phone merge sheet (#2215), fixed dark-mode phone status bar and header clock visibility (#2234, #2235), and bumped mobile to `0.1.24` (build `28`), aligned across Android APK and iOS TestFlight.

## 0.2.89

- Unified desktop & mobile redesign: redesigned every desktop and phone screen around one page system, restoring keyboard and mobile accessibility, empty-org automation refresh, copy toasts, Escape dismissal, frozen merge confirmations, narrow sidebar footers, and consistent corner notices (#2190, #2194, #2195, #2198, #2199, #2202, #2207).
- Agent updates & model picker: added an agent CLI update card that updates each agent using the installer that manages it (#2205); read model lists and efforts from the active agent, scoped Antigravity model reads to the requested sign-in, and opened the composer model menu consistently (#2203).
- Autopilot & bot guards: enabled Autopilot to auto-fix code-caused CI failures by default while stopping on external failures (#2206), hardened bot credential and unsigned-post guards (#2209), and allowed merged pipeline runs to continue onto follow-up pull requests on the same branch under current permissions (#2210).
- Mobile media streaming & chat attachments: hardened bare and nested media path resolution and preview caching (#2208), streamed mobile videos through a native range cache with direct PDF and document opening (#2211), kept mobile previews alive under cache pressure and stopped cancelled downloads (#2212), and fixed mobile audio preview palette crashes and playback error visibility (#2213).
- Mobile release: bumped mobile to `0.1.23` (build `27`), aligned across Android APK and iOS TestFlight.

## 0.2.88

- Autonomous full-access bots & session branch/title parity: enabled unpaused full-access bots to operate across sessions, worktrees, projects, and allowlisted browser/simulator/VM/SSH/cloud tools with strict default-deny RPC gating, org isolation, protected store files, and server-verified MCP session tool tokens; upgraded unpushed auto-generated session branches from AI titles across desktop and headless runtimes, defaulted `preferences.nameBranchesFromFirstMessage` to true, and aligned desktop and mobile session titles (#2200).
- Mobile UI polish: resolved Cloud VM and Settings inner-tab UI issues (#2201) and fixed modal keyboard, safe-area, scroll, and status-bar translucency issues (#2196).
- Build hygiene: allowed `update_user_preferences` in non-desktop Rust tests so `local-ui` builds compile cleanly (#2204).
- Mobile release: bumped mobile to `0.1.22` (build `26`), aligned across Android APK and iOS TestFlight.

## 0.2.87

- Grok Build Cloud Agents: added Grok Build Cloud Agents provider connection, model listing, launch, and detail views across desktop and mobile, hardened URL validation, auth fences, SSE timeout/504 retry handling, error cleanup, and mobile organization switching (#2192), and gated `ProviderPromptError` arms in `grok_build_connect` so Linux builds compile cleanly (#2197).
- Mobile artifacts & resumable uploads: fixed mobile artifact disconnects and video thumbnails, added resumable uploads, and addressed offset recovery, security, and mobile lifecycle findings (#2193).
- PR creation & agent recovery: handled split `pushurl` pull request creation, offered agent recovery on PR failures, and hardened prompt fencing and notifications (#2191).
- Mobile release: bumped mobile to `0.1.21` (build `25`), aligned across Android APK and iOS TestFlight.

## 0.2.86

- Session header layout & toggle bar: aligned session header chips (pipeline, issue, automation, cloud location, quick-chat place, issue work, cloud chat switcher, and worktree base warning) on a single 24px baseline, fixed pipeline pinwheel vertical misalignment and clipping, and kept the CloudLocation hover highlight scoped to the interactive trigger button (#2189).
- Mobile automation history: ordered mobile automation run history newest first by removing the redundant reverse in the phone RPC handler and sorting loaded runs descending on mobile (#2188).
- Mobile release: bumped mobile to `0.1.20` (build `24`), aligned across Android APK and iOS TestFlight.

## 0.2.85

- Mobile media, artifacts & chat UX: added inline video, image, and document thumbnails and published artifact cards in mobile chat and cloud workspaces, unified user and agent media and artifacts in the mobile Artifacts tab with Go-to-message jump and highlight, added chunked Rust artifact, document, and Windows-path streaming with hardened path-scope checks, added desktop video support in `LocalArtifactViewer` and `LocalArtifactsTab`, kept long user prompts in a single unified bubble on mobile, and fixed a native iOS `Uint8Array` JSI crash (#2187).
- Merge-gate settings: added a default-on `allowSessionsToMergePrs` toggle under **Settings** → **Git** so interactive coding sessions may merge pull requests directly unless the user opts into enforcing the merge-gate prompt policy, while keeping cloud workspaces, unattended automations, outside-work/ticket runs, person-only projects, and gate-held pipelines restricted and failing closed on unreadable settings (#2186).
- Mobile release: bumped mobile to `0.1.19` (build `23`), aligned across Android APK and iOS TestFlight.

## 0.2.84

- Phone pairing & servers: computers now ask for approval before a new phone on the same account pairs, every server page supports pairing a phone and lists its paired phones with provenance, and the phone clarifies QR provenance and missing server commands (#2183). Legacy SSH server installs upgrade cleanly, running servers hand over cleanly on reinstall and prefer newer signed copies beside them, idle Linux servers stop burning CPU on file-watch reads, and missing signed server releases report clear guidance (#2172, #2175, #2182).
- Sessions & chat performance: eliminated session-switch and cold-send lag on long and handed-off chats while fixing scroll anchoring and mobile reconciliation (#2176); added paired-machine session menus, forking cloud and paired-machine chats at their last finished turn, working-agent warnings before session deletion, and reliable **Delete organization…** confirmation (#2180); kept remote replay under the 1 MiB relay limit with steadier paired-machine retries (#2179); and sped up worktree deletion and merge/fetch caching (#2177, #2178).
- Agents, cloud automations & reliability: enabled Antigravity on outside work with hardened isolation and allowed `bypassPermissions` mode in cloud runtime scheduled and ticket runs (#2177, #2184); preserved conversations when Claude Code refuses root bypass mode, supported forking Claude chats with newer record types, let quiet conflict helpers finish merges, backed off refused sign-in tokens, and tightened Asker/Autopilot turn provenance (#2172, #2173, #2181).
- Mobile & CI hygiene: bumped mobile to `0.1.18` (build `22`), extended `terminalx-serve` macOS build timeouts, and fixed cloud automation WebKit and data-version allowlist checks (#2174, #2185).

## 0.2.83

- Tickets: the Overview shows one card for each ticket wherever it is worked on (this Mac, a paired machine, or the cloud), with a table for tickets alone (#2154), and the sidebar keeps the cloud tickets that ended today with their result and pull request (#2160). "Work on tickets" on the Automations page is now one sentence with four choices, a project can be checked and prepared for agents, and a scheduled run can look for upkeep and propose tickets (#2155); what may be about security stays with the run and gets no ticket (#2158). By default the author of a pull request now looks once at small review findings before the merge, so a review with small findings takes one more round (#2155).
- Code from other repositories: a session from a fork's pull request says whose code it is and waits with the project's setup, Git hooks, and Claude and Codex settings until you press **Run setup** (#2157); a project folder on another repository's branch waits for your yes above the chat in the same way (#2161). "Stop session" stands beside a message that has to wait for the agent, on the desktop, and on the phone with its next update (#2165).
- Servers: TerminalX now installs only signed versions on a server, as a service that is back after a restart, and a server set up that way will keep itself up to date without cutting work short. Where no such version for servers is out yet, setting up a new server over SSH ends with a message that says so. Servers already set up go on as before (#2164). Where TerminalX runs as root, a Claude Code chat set to Bypass starts in Auto and says so (#2151, #2166).
- Swarms and Auto PR: swarm workers on other devices start in the coordinator's permission mode, get messages after their turn, post long reports, and carry on after a restart or while their device was away (#2130). A run that only waits no longer blocks its folder for other sessions, and a folder that is in use says so in the chat (#2152).

## 0.2.82

- Agents on tickets & Codex project settings: agents started from an issue, pull request, or other service event (and their reviewers) use workspace tools to read, edit, and run commands while connected services and MCP servers stay with user-started chats, with Claude Code, Codex, and Gemini running automatically and other agents requiring approval (#2137); Codex chats in projects with a `.codex` folder now start without project `.codex` settings or project `AGENTS.md` until reviewed and approved via **Review** → **Use settings**, and keep those settings unused on headless servers (#2136).
- Cloud workspaces & Auto PR: added cloud VM parity for saving plans, session links, continuing sessions, linking issues, auto-resume, PR stacks, and split views (#2128); improved exact pending-message matching, ID-linked retries, and a 48 KB message guard (#2126); surfaced Auto PR and cloud VM attention reasons, start failures, update-check failures, and out-of-compute VM/organization names across desktop and mobile (#2127); enabled taking labeled GitHub tickets to merge across cloud, servers, and local machines (#2118); linked issues on machines without the desktop app (#2134); and kept Auto PR and waiting runs aligned with current user settings (#2123, #2125).
- Chat loading, turns & sidebar reliability: loaded latest conversation turns first after restart while queuing older history downloads and detecting tail gaps (#2131); improved prompt answer responsiveness, mid-turn steer ordering, and Claude prompt accounting (#2133); gated chat pipeline actions on write authority, preferred live mobile summaries, and hid `terminalx-status` blocks from chat transcripts and streaming replies (#2129); and kept the Bots panel visible in the sidebar when grouping sessions by status (#2132).
- Mobile & CI hygiene: bumped mobile to `0.1.17` (build `21`), and updated WebKit layout checks for paged chat loading (#2135).

## 0.2.81

- Cloud workspaces & runtime parity: brought cloud sessions to parity for resend, fast mode, follow-ups, cost, prompts, unread counts, AI assist, and MCP status (#2120); improved agent switching, VM sign-in recovery, sent-bubble UX, and live sync/history/approval/repository recovery (#2109, #2115); paginated large history, delivered late events, and retired signed-out agents (#2114); reconnected immediately after cloud VM sleep (#2112); showed resume elapsed time while waiting on slow resumes (#2106); and stabilized Cloud VM cards with a Continue action when restarts interrupt answers (#2108).
- Session-to-PR autopilot & long chat performance: enabled taking any session all the way to a merged pull request and sped up opening long chats without blocking (#2121), and tightened end-to-end ticket pickup-to-merge tracking (#2111).
- Desktop UI, terminal & sidebar polish: unified the terminal panel on one surface with compact tabs and grouped actions (#2110), scoped right-sidebar overview and swarm state strictly to the active session (#2119), retired stale composer error banners on working sessions (#2117), kept dialog content visible in Safari (#2116), and ensured Settings buttons and full model names stay visible (#2104).
- Mobile & build hygiene: polished Settings screens and guards on iPhone Duo (#2107), bumped mobile to `0.1.16` (build `20`), added coding-agent repository instructions and path checks (#2122), and exposed `ai_edit` and `side_question` to headless `terminalx-serve` builds (#2124).

## 0.2.80

- Terminals, agent switching & session order: restored the terminal dock in both the right panel and under the chat, fixed copy/paste/close/split-pane and `Ctrl+W` terminal shortcuts, asked before closing busy terminals on Windows, kept earlier conversations and drafts intact across agent switches and closed cloud session tabs, and aligned next/previous session shortcuts with on-screen sidebar and compact workstream order (#2096, #2102).
- Cloud workspaces & organizations: sped up initial cloud refresh ramps with immediate relay notify wakeups and parallel pre-create RPCs (#2103), allowed `terminalx_managed` compute to build environments with clearer client-side error messages (#2099), and disambiguated organizations sharing a name across every list and sidebar heading (#2098).
- Desktop UX & settings polish: deduplicated Overview presence and polished narrow chat, right panel, and portfolio layouts (#2101), cleaned up Settings modal sub-tabs, cards, routing table, and narrow layouts (#2097), and disabled spell check and autocorrect on project and branch search inputs (#2100).
- Mobile: resolved iPhone Duo folded and foldable split UI issues (#2105) and bumped mobile to `0.1.15` (build `19`).

## 0.2.79

- Portfolio Control Room & Quota Pace Engine: added the experimental Phase 6 Portfolio Control Room, Compact Workstream Sidebar, Structured Reports, and Live Quota Pace Engine (off by default) (#2092).
- Automation CLI/MCP & Computer Use: added automation CLI and MCP commands and enabled computer use targeting TerminalX windows (#2088).
- Agent turns & Autopilot reliability: stopped timing out live agents that go silent while working while cleanly completing quiet reopened ACP turns (#2087); tightened `Asker` `note_sent` ordering, stale PR-head stop clearing, and pushed-notice state checks (#2089); and unwrapped Claude Code `pasted_content` tags in `Asker::submitted` for pipeline turns (#2093).
- Desktop UX polish: made the Session Overview menu more compact and anchored it to the right edge so it stays clear of messages (#2090), and removed the proactive long-session composer warning banner (#2091).
- Mobile & CI hygiene: fixed iOS ATS error leaks, image MIME mismatches, and duplicate mobile error cards (#2094); bumped mobile to `0.1.14` (build `18`); and resolved main Vitest guard checks and the Linux `ureq_closed_socket` test flake (#2095).

## 0.2.78

- Autopilot automatic CI fixing: added opt-in automatic CI check fixing in Autopilot with per-project and per-run switches, per-job failed log collection, guarded single-commit pushes, protected-file and moved-test checks, diff previews before approval, and unified failure phrasing across engine and UI (#2069, #2070, #2072, #2073, #2074, #2081, #2083, #2086).
- Cloud sessions, structured chats & model switching: tracked live structured chat agents as active without blocking idle cleanup, applied model and effort changes across Claude and Codex chats, surfaced waiting approvals and per-session worktrees in cloud sessions, stopped busy launches from blocking workspace tab listings, and polished cloud desktop screenshots, stats dismissal, Windows terminal paste, and shell restarts (#2059).
- Runtime, networking & Codex/Windows reliability: vendored patched `ureq 2.12.1` and hardened desktop socket handling so connections closed right after an answer on macOS no longer panic or drop responses (#2079, #2080); recovered Codex chats after thread refusal, fixed Windows SSH `Include` wildcard matching and watched paths (#2078); and allowed worktree deletion when a session runs in a plain folder above it (#2075).
- Desktop UX & interaction polish: kept chat footer banners opaque and moved Session Overview left of the right-panel toggle (#2085), kept toast decks steady while hovered, focused, or pressed (#2071), closed dialogs on a single Escape key over tooltips while keeping chat lists open (#2077), and enforced readable session titles across widths (#2076).
- Mobile & test hygiene: bumped mobile to `0.1.13` (build `17`), isolated `serve` tests from host agent binaries and keys (#2082), stabilized PR comment WebKit layout checks (#2084), and expanded nightly/manual macOS CI timeouts (#2079).

## 0.2.77

- Autopilot & CI pipelines: added Autopilot trial mode (#2056), surfaced runs waiting on user action in Overview (#2039), clarified what Autopilot is waiting for while counting only human answers (#2068), limited each pull request to a single unfinished Autopilot run (#2064), and pushed author fixes automatically when a user forwards a failed check (#2038).
- Swarms & cross-device fleet: shipped heterogeneous multi-agent swarms, cross-device fleet relay, model selection dialogs, and HTTP 400 recovery (#2033); allowed non-git swarm roots, routed agents to MCP swarm tools, and kept swarm sessions running (#2040); and restricted swarm auto-start strictly to explicit `/swarm` commands (#2047).
- Remote SSH, onboarding & runtime reliability: added zero-terminal SSH auth, auto-resume, RPC parity, and 60-second quick setup (#2035); shipped atomic prewarm adoption, fresh dead-driver recovery, and ephemeral lent sessions for structured chat and Codex (#2063); released idle runtimes when agent commands finish (#2061); stopped counting dead processes as active work (#2053); and fixed Rust, Linux, and Windows test faults (#2048, #2053, #2058).
- Desktop UX, panels & layout polish: preserved chat history when switching agents while polishing the header, terminal, and status sidebar (#2045); opened reviews, logs, and shells in the right panel and restored tab shortcuts (#2043); opened Session Overview on new session send (#2036); added Bot Settings orgs/connectors, calm-header `ChatTabMenu`, and local file-watch auto-start (#2060); kept agent messages outside the Working fold, gated composer scrollbars, and wired progress guidance (#2034); used native `copyText` in `ExternalMcpSettings` and `VerifyPrCard` (#2037); and kept session titles readable in narrow headers (#2067).
- Mobile & CI hygiene: resolved tablet split-pane tab-bar overlap and sidebar header crowding (#2062), bumped mobile to `0.1.12` (build `16`), resolved Clippy lints from remote sign-in and auto-resume (#2066), and updated frontend and WebKit layout checks (#2041, #2044, #2052, #2065).

## 0.2.76

- Mobile adaptive layouts & rich E2EE push notifications: added adaptive list-detail split layouts across Sessions, Machines, Bots, Settings, Cloud, Issues, and Automations for tablets, iPads, and foldable phones (#2031); added end-to-end encrypted rich push notifications with the iOS Notification Service Extension and granular event kinds (#2024), plus per-Mac mobile push controls and per-device push preference filtering (#2030); opened chat media in the right sidebar by default and removed mobile media size limits (#2029).
- Desktop UX, 3-pane model picker & New Bot parity: upgraded the shared model picker to a 3-pane layout (#2023); upgraded the New Bot modal with viewport-anchored Host, Agent, Project, Picture, and Templates pickers (#2020); added project picker search and sort, fixed grouped shortcuts, and aligned last-response ordering (#2028); and removed the inline shortcut hint beside the sidebar footer settings icon (#2019).
- Verify PR, Automation approvals, External MCP OAuth & CUA rim: wired authenticated guest VM execution for Verify PR, added the Automation `ReviewBeforeSend` approval queue UI, native macOS non-activating target-window rim overlay for computer use, inline line-level GitHub PR review comments, and the live benchmark survival probe (#2025); added External MCP OAuth 2.1, cross-machine policy guards, and Desktop Settings UI (#2026).
- Session, Cloud VM, Claude & Git reliability: removed unnecessary mid-turn silence timeouts for live structured chat turns (#2027); cleared Needs attention on resolution and turn completion (#2022); cut Cloud VM connect overshoot, closed stalled turns past `MAX_TURN_SILENCE`, and hardened signal exits, sign-in guards, desktop sizing, and Windows tests (#2014); surfaced Claude folder trust prompts safely and deduplicated failure recovery cards (#2021); prevented `git-lfs` smudge and post-checkout hangs (#2017); and preserved parent conversations across stdio, worktrees, and Codex forks (#2015).
- Build & CI hygiene: updated `infra/ci-runners/macos-rust.py` (`git::` filter and `bench/suite/` frontend rule), resolved Rust Clippy `-D warnings` lints across `phone/rpc.rs`, `mcp_http.rs`, and Linux `computer/indicator.rs`, and moved `tar = "0.4.46"` to cross-platform `[dependencies]` in `src-tauri/Cargo.toml` for Windows builds (#2032).

## 0.2.75

- Semantic PR review, Lead + Sidekick loadouts & Verify PR: added Semantic PR Review Guide View with diff grouping, move/copy detection, bug catcher, and 1-click autofix; added the Lead + Sidekick dual-model loadout engine, picker, and delegation strip; added 1-click Verify & Record PR, background computer-use and tree-fingerprinted session-transfer hardening, zero-LLM automation pre-filters, and the reproducible cross-platform benchmark suite (#2012, #2016).
- Structured handover, OS sandboxing & MCP gateway: preserved structured agents across exec handover with zero-ghost idle rest, added standby Claude pre-warm, a shared loopback MCP gateway with anti-clickjacking approval modal, hash-chained tail-first transcript sync, local OS sandboxing with declarative `SecurityProfile` settings, and full external-agent TerminalX parity over stdio and Streamable HTTP MCP (`terminalx mcp --full` / `http` / `config`) (#2009, #2011).
- Integrations, secrets, voice & browser inspection: added full Jira Cloud ticket integration across Rust, Desktop, and Mobile (#2005); wired 1Password secret handle injection and output scrubbing, local ONNX voice capture and model setup UI, multi-route SSH/machine failover via federation route ranking, live CDP React-Fiber/ARIA inspection in browser screencasts, and restored `THIRD-PARTY-NOTICES.md` (#2006).
- Mobile, notifications & desktop UI polish: completed end-to-end Apple Push notification delivery across desktop and mobile (#2010); added native iOS Live Activities, Android 16 live updates, and voice capability probing (#2011); moved mobile **+ New session** to the Sessions header (keeping the tab bar to five tabs) and bumped mobile to `0.1.11` (build `15`) (#2007); prevented Command Palette results from collapsing into the footer in WebKit (#2008); and opened sidebar menus to the right while cleaning up long-paste attachments (#2013).
- Build & CI hygiene: updated `infra/ci-runners/macos-rust.py` Apple-only and macOS test filter rules, resolved Rust Clippy `-D warnings` lints across `session_artifacts.rs`, `automations/taint.rs`, `issue_ops/jira.rs`, `issues/jira.rs`, `structured_chat/sidekick.rs`, and `os_sandbox/tests.rs`, added `ssh: None` to `src-tauri/serve/tests` `Target` initializers, and copied `mobile/modules` in `scripts/test_compiled_icons.py`.

## 0.2.74

- Automations & issue lifecycle triggers: added GitHub Issue (`githubIssue`) and Jira Issue (`jiraIssue`) polling sources with minimal-field/incremental JQL polling and batched deletion checks (Jira `bulkfetch` and GitHub GraphQL), expanded issue lifecycle events (`created`, `updated`, `deleted`) across GitHub, Linear, and Jira plus `updated` and `closed` PR events, hydrated issue bodies for bot duties, and added desktop trigger fields, badges, and validation (#2004).
- Mobile automations: added automation search, status, and trigger filters, Cloud/Sessions automations shortcuts, Jira/GitHub issue trigger editing, and cloud schedule prompt read-for-edit support (#2004).
- Build & lint hygiene: replaced the arbitrary `text-[11px]` class in `CloudAntigravitySignInDialog` with `text-2xs` to satisfy `lint:type-scale`, and gated macOS-only dictation and Hex probe helpers in `src-tauri/src/dictation.rs` and `src-tauri/src/transcription/hex.rs` so Linux `cargo clippy --all-targets -- -D warnings` builds cleanly.

## 0.2.73

- Agents, harnesses & MCP: added automatic cross-agent quota failover and project shared memory (#1993); made the OpenCode harness first-class with custom providers, readiness probe, live model/effort selection, and ACP CLI checks (#1984); added opt-in Executor (`executor.sh`) MCP Gateway with Keychain tokens and schema parity (#1985); and added `skills-lock.json` detection with opt-in `npx skills` sync and `DESIGN.md` recognition (#1983).
- Cloud workspaces & VMs: added per-workspace Antigravity sign-in via VM `agy acp --login` (#2000), launch timers, deleting/connecting/loading UX fixes, installed-only agent filtering, and Antigravity support (#1994); fixed Codex model catalog reading from the cloud grant home and unavailable error copy (#1998); fixed `NewCloudWorkspaceDialog` WKWebView collapse and active organization selection (#1997); and added `exe.dev` `environmentRecipes` / `vm recipe doctor` plus a zero-dependency `.excalidraw` viewer (#1987).
- Chat, background tasks & dictation: expanded running background tasks inline with live output, cancel/kill controls, and persisted trace events (#1979, #1992); kept Working status active when live tool calls follow settled turns while clearing idle working animations immediately (#1979, #2001); and shipped dictation floating-window isolation, repo symbol repair, push-to-talk ergonomics, and Hex probe support (#1986).
- Desktop UI & settings polish: resolved layout, alignment, overlap, and overflow issues across Settings modal sub-tabs/cards/dialogs, Bots, Automations, Cloud VMs, Dashboard, and app pages (#1980, #1981, #1982); fixed Rust Clippy lints across `mcp_gateway.rs`, `mcp_control.rs`, `session_agent_failover.rs`, `skills_sync.rs`, and `transcription/{hex,personalization}.rs`.
- Mobile parity: added the Cloud Desktop viewer with zoom, quality, and remote hotkeys (#2002), Claude subscription sign-in with paste-back code flow (#1999), TerminalX Managed Compute in launch and setup flows (#1995), GitHub App OAuth flow with duplicate-launch protection (#1989), and `botStarted` sessions in `bots.home` chats (#1988); bumped mobile to `0.1.10` (build `14`) (#1990, #1996, #2003).

## 0.2.72

- Cross-agent switching, session handoffs & forks: picking another agent's model switches the chat at once and holds the conversation history for the user's next message across every send path (composer, Queue/Steer, attachments, slash commands, and edit/resend), writing prior turns directly into the handoff in chronological order while preserving the Recent context / Full transcript choice for **Continue in New Session**; keeps earlier conversation turns visible above switched chats with a single inline switch/continue/fork marker (with a link to the parent chat), starts a real new session for **Continue in New Session** with `(fork)` naming, stops counting Swarm workers as provider switches, removes the unused provider bar and `Chat provider icons` setting, and aligns every project session row to a single current-agent icon slot (#1970).
- Cloud desktop, organizations & bots: fixed Cloud Desktop VNC `Shift+Esc` key capture and compact Display popover dismissal, kept Composer Swarm toggles reactive, deduplicated image pane fullscreen controls and `data:` image IDs, polished the organization creation header, step rail, and wide-screen layout, replaced temporary bot mascot avatars with the new character WebP set and renamed `OrcaBot` symbols, and removed `THIRD-PARTY-NOTICES.md` (#1970, #1977).
- Structured session handshake reliability: ignore pre-warm handshake `TurnStarted` events when no turn is open so idle sessions do not report a spurious active turn (#1978).

## 0.2.71

- Cloud VM & Claude sign-in recovery: report failed Claude turns once in the agent's own words rather than showing duplicate signed-out cards, keep stale result frames with their turn, add a direct **Sign in again** action on signed-out turn cards (with clear permission guidance when org logins cannot be managed), report refused credentials on the structured path, and recycle the signed-out agent process so queued prompts run against a fresh sign-in (#1976).
- Runtime-stopped turns & duration accuracy: end turns interrupted by workspace runtime stop signals (`129`/`130`/`143`) as stopped with a single post-turn notice (and render previously saved transcripts the same way across desktop and mobile), keep notifying swarms and automations of signal-stop failures while running provider callbacks unlocked, and time structured turns with a monotonic clock (or the agent's last timestamped activity for older saved turns) so suspended VMs no longer inflate turn durations (#1976).

## 0.2.70

- Organizations, Browser v3 & chat links: added the Organizations dropdown switcher and Settings sidebar section below Projects (#1975); shipped Browser v3 polish with Network Waterfall, CPU throttling, Live Design Style Tweaker, DevTools/Inspector tooling, Windows `v20` cookie import, and Cloud Desktop/Browser parity (#1972); allowed chat links outside the active workspace to open in TerminalX or native apps with context-menu confirmation before opening internally (#1974); and fixed a `clippy::unnecessary_lazy_evaluations` lint in `src-tauri/src/browser/ui.rs`.
- Swarms & desktop UI: wired the remote `swarm/1` RPC client across board, panel, and session views, kept the Composer toolbar clean with sticky `+` menu Swarm persistence, bounded nested SVG pinwheel sizing in the Swarm Hive graph (#1969), and moved the update notice to the bottom-right deck (#1965).
- Session, runtime & quit reliability: kept desktop sessions signed in across updates, handovers, and Keychain retries (#1967); quarantined corrupt boot/session JSON with hardened atomic writes and Unix parent-directory syncs, unblocked quit when runtime startup fails, bounded `stop_all` quit timeouts, and guarded `--project-root` boot (#1966, #1968).
- Mobile, docs & maintenance: improved mobile reconnect recovery, collapsible projects, issues browser, and Android pairing (#1971); streamlined `README.md`, restored Acknowledgements, completed `THIRD-PARTY-NOTICES.md` license attributions (#1964, #1973), and bumped Vite (#1963).

## 0.2.69

- Cloud VM & Chat-first parity: unified the 3-pane Chat-first layout across Local PC and Cloud VM views, added single-row overlapping provider icons, unified timeline, 1-click mid-chat switching, inline chat media, turn review, and hardened Cloud VM desktop input, adaptive streaming, long-session durability, reconnects, and telemetry (#1945).
- Swarms & remote sync: shipped persistent 4-layer task inheritance (#1957), `swarm/1` remote RPCs, server-backed sticky Swarm config, a multi-run history switcher, always-accessible Swarm settings with polished popover UX (#1962), aligned workspace labels, MCP `title`/`model`/sharded `add` support, and dense Hive hex label overlap fixes (#1943).
- Bots & Windows parity: enabled the Windows bots runtime alongside updated Bots UI, settings, and OAuth connectors (#1961), plus native Win32 secure and confirm dialogs for cloud logins (#1945).
- Browser, agents & build hardening: added native OS clipboard, zoomed overlay framing, console/HAR export, Windows DPAPI import, and CDP/screencast hardening for browser previews (#1942); ensured agents intentionally closed by the app are not shown as failed (#1959); and fixed the `remote/ports.rs` async desktop admission guard compilation error and Rust Clippy lints.

## 0.2.68

- Agent steering, ACP & Codex reliability: handle `Send now` across all engines and prevent wedged handover turns (#1954), recover stalled ACP `ask_question` turns and route non-PTY tabs to `StructuredStdio` (#1951), avoid false timeout warnings during quiet Codex turns (#1953), and prevent transcript reads from creating phantom background tasks (#1955).
- Status mark, model picker, AI Editor & swarms: unified the 4-dot status mark and working wave across states, shipped the shared model picker with Favourites and AI Editor writing help, and hardened swarm worktree safety, agent attribution, and Windows tool paths (#1952).
- Browser & Cloud VM desktop: added full-duplex CDP, a binary screencast channel, and double-buffered Retina rendering for browser previews (#1949); eliminated Cloud VM desktop click lag with pipelined RFB, TigerVNC clipboard isolation, a hardened RFB watch filter, and a dark XFCE theme (#1947, #1948); and resumed existing GitHub installations during cloud organization setup (#1956).
- Local runtime & build hardening: hardened local runtime FD handling, auto-recovery, and PTY exhaustion UX (#1946), replaced macOS sidecar binaries atomically on a fresh inode for AMFI compatibility (#1950), and fixed a Linux `clippy::useless_conversion` lint in `copy_text`.

## 0.2.67

- Codex automations startup reliability: use structured stdio for new Codex automations while preserving the per-tool approval gate and legacy terminal preference, keep unapproved worktrees untrusted for the lifetime of the launch, and report unexpected Codex exits to outstanding turns (#1944).
- Sidebar accessibility & CI hygiene: raised the sidebar `Select sessions` trigger to 12px (`text-xs`), aligned `TurnBlock` memoization and WebKit layout checks (`chat-transcript`, `bot-pages`, `composer-controls`, `sidebar-extras`, `cloud-session`) with the collapsed activity-group, working-indicator, unified-picker, unread-batching, and non-busy waiting states, and stripped broken third-party `packages.microsoft.com` apt sources in CI runners.

## 0.2.66

- Active sessions & seamless updates: keep active agent sessions running across TerminalX updates, keep users signed in across server restarts and client updates, preserve Codex replies and queued follow-ups, and let mobile follow-ups steer live PTY Codex/Claude turns (#1924, #1935, #1939, #1940).
- Swarms, model picker & AI editor: added swarm hive/replay and protocol updates, unified model picker and shared model defaults, AI editor writing help, and ignored completed swarm worker tabs in unread counts while re-marking open mobile tabs read on completion (#1891, #1925, #1940).
- Antigravity plugins marketplace: added the Science shelf with SKILL.md command detail modal plus the remaining 5 Antigravity marketplace shelves, logos, and detail pages (#1926, #1936).
- Browser & UI polish: improved HiDPI 2x PNG browser preview sharpness, viewport presets, zoom, navigation, annotation accuracy, and preview stability; unified working indicators, collapsed nested activity groups, handled Antigravity 404 notices, fixed busy/recovery composer states, removed duplicate submenu spacing, and added bulk session and organization admin cleanup actions (#1927, #1933, #1934, #1937, #1938, #1940, #1941).
- Mobile & build hygiene: bumped mobile app version to `0.1.7`, restored checklist continuity and performance improvements, and added `composer-command-chip` timing to `scripts/webkit/check-times.json` (#1928, #1934).

## 0.2.65

- Mobile sessions and bots show live status groups and a four-dot status indicator (#1923).
- Improve mobile UUID compatibility with Hermes, refresh Codex models, and filter swarm tabs by session (#1923).
- Support external media previews through the phone runtime (#1923).

## 0.2.64

- Local mid-turn steering: enabled `Steer` in the desktop Follow-up Mode menu for local sessions (Antigravity, Codex, Claude, Pi) so guidance can be injected into running turns without stopping them (#1919).
- Mobile ACP & Antigravity tool summaries: replaced generic `"Used tool"` / `"Used a tool"` rows in the expandable `Working for Xs` activity fold with real tool verbs and targets across ACP/Antigravity tools (`default_api:*`, `execute`, `run_command`, `read_file`, `manage_task`, etc.) and bumped mobile iOS/Android build to `9` (#1919).
- Runtime & Claude reliability: committed Claude `stream-json` assistant frames directly to the structured transcript, resolved a `FramePool::submit` concurrency deadlock during blocking permission hooks, and gated desktop bot-containment prompts on active bots while preserving all bot security and untrusted-repo Claude launch hardening (#1919).
- Responsive Bots & CI stability: improved narrow-viewport wrapping and inspector responsiveness for Bots headers, cards, and panels, and fixed all remaining Rust, Windows, `serve-tests`, `machines-e2e`, and Linux/macOS WebKit layout checks on `main` (#1919, #1920).

## 0.2.63

- Cloud VMs & Interactive Desktop: added a dedicated Cloud VMs fleet hub in the sidebar and command palette with organization scoping, live status filters, 1-click Open Chat, Desktop, Share, Wake/Stop, and live side-by-side interactive Linux desktop inside Cloud VM sessions (#1913, #1914, #1916).
- Bots V2.1: enabled Bots by default with an expandable multi-session bot tree in the sidebar, unified live Status Groups, a chat-first bot workspace with toggleable Inspector (Work, Duties, Setup), Team Brief drawer, Quick Hire recommended access defaults, and mobile Bots V2.1 parity (#1913, #1916).
- Chat composer & mobile parity: added a collapsible Tasks checklist panel above the mobile composer, 2-level expandable `Working for Xs` / `Worked for Xs` activity folds on mobile, reduced expanded work activity height to `360px` on desktop (`240px` on mobile), hid Read Aloud on mobile when local TTS is unavailable, and removed the inline code white border and listening text banner (#1913, #1916, #1917).
- Immediate mid-turn steering & durable mobile outbox: follow-up messages steer active Antigravity, Codex (`turn/steer`), Claude, and Pi turns immediately instead of blocking in the local queue, and queued mobile sends persist across disconnects and auto-resend idempotently on reconnect (#1917).
- Mobile New Session projects load cleanly without per-repo `gh` timeouts (#1915).

## 0.2.62

- Sidebar sessions are grouped by live runtime status (#1908).
- One live Steps checklist works across Codex, Claude and Antigravity (#1909).
- Automations run non-PTY offered agents with structured input/output and lifecycle hooks (#1907).
- Chat activity stays aligned; long prompts and command histories scroll independently, and dictation keeps the composer border neutral (#1910).
- The Overview panel refreshes linked pull request titles and states and preserves multiline GitHub metadata (#1910).
- Mobile transcripts open session images and videos, including resolved attachment paths (#1910).
- Session titles describe the task behind slash commands, terminal snapshot warnings omit session identifiers, and CI selection and Rust Clippy issues are fixed (#1911).

## 0.2.61

- Mobile parity: the phone app gains session and worktree lifecycle
  controls, pull requests, CI logs, review threads and git sync, diff review
  and editing, issues and pipelines, a unified agent dashboard, Bots
  authoring, live swarms and runs, automations and personas, artifacts,
  machine settings, full-duplex voice and Read Aloud, stats, org admin, and
  iPad, widget and share-extension support, with the Phone RPCs behind them
  (PRO-626–PRO-643, #1893, #1895, #1897, #1901, #1902, #1904, #1905, #1906).
- The phone recovers missing host credentials by itself when signed in to a
  TerminalX account, and detects the simulator signing team (#1896).
- Plugins: Build with Google and Design, Creative & Media marketplace
  shelves, with detail pages, local runtime sync for Claude Code and Codex,
  and starter prompts that open a chat with the plugin's chip (#1888, #1889).
- Home polish, AI Edit on Home and local agents, Windows voice, automations
  for offered agents with drafts, and queued follow-ups (#1890).
- New sessions keep the default model chosen in Settings › Default models,
  and the favourite model slots now agree across desktop and phone (#1899,
  #1900).
- New sessions are titled by the session's own agent in 3–7 words (#1903).
- Send stops dictation in the chat composer, a tighter model chevron and a
  solid TerminalX emblem (#1887).
- Simulator two-finger scrolling, top controls placement and dictation
  auto-scroll fixes (#1892).
- The Projects sidebar hides removed workspaces, Antigravity Claude/GPT
  limits sit behind an experimental flag, and Antigravity limits show reset
  countdowns (#1898).
- A rewritten README with a hero image; reference sections moved to docs
  (#1894).

## 0.2.60

- Google Workspace plugins: the Customizations view is now Plugins, with
  end-to-end Google Docs, Sheets, Slides, Drive, Calendar and Gmail
  marketplace plugins using loopback OAuth, Keychain token storage, a
  built-in MCP server, managed skills and `/` commands (#1883).
- Undo, edit and rewind: Undo to this point shows a real file-diff preview
  before it changes anything, Edit Message edits the prompt inline, and
  rewind works for every agent carrier; plus P0 desktop UI polish (#1885).
- Composer: each `/` command has its own icon, a picked command shows as a
  chip, the run-location picker is always visible, and composer tools stay
  reachable (#1877).
- Sidebar footer is an icon-only row with Settings and its shortcut hint,
  Pull requests, Issues, Update and Account (#1878).
- Stopped turns read as Stopped instead of Failed, the swarm coordinator
  keeps its swarm after an errored or stopped turn, and swarm board and
  question states are clearer (#1879).
- Chat, shell and usage fixes: stopped replies, the status pinwheel,
  right-panel links, window controls, per-limit usage reset times and
  Windows notification clicks (#1882).
- Automations: expired Monitor tasks no longer keep a run open, and a stale
  run can no longer overwrite the summary, so successful runs stop showing
  as Failed (#1884).
- Faster `pnpm tauri:dev` startup and no more Windows dev-build stack
  overflow (#1880).

## 0.2.59

- Native iOS and Android simulator dock with agent browser and simulator
  control, allowing agents to inspect, drive, and capture running simulators
  directly inside the workbench (#1867, #1868).
- Turn-scoped code review and right-panel diffs: each completed turn shows a
  file summary bar that opens a turn-scoped Review panel with an Agent Edits
  rail, and clicking files from Changes or Turn Changes opens auto-wrapped
  diffs directly in the right panel (#1864, #1866).
- Vertical Right Panel Overview hub: restored the unified Overview hub for
  PRs, subagents, running background tasks, scheduled watchers, daemons,
  goals, artifacts, and uploads with live sync and accurate draft PR status
  (#1855, #1857, #1858, #1860, #1861).
- Browser login import, profile management, and an interactive onboarding
  checklist to get projects and authenticated browser sessions set up faster
  (#1854, #1869).
- Chat and composer polish: unified the vertical chat spine, polished Plan
  Mode, added cross-provider model loadouts with Favorites and Quick Slots,
  wired the image annotator to send annotated screenshots directly to chat,
  connected SideQuestionDrawer end-to-end via the `ask_side_question` RPC,
  lifted bottom-right error toasts clear of the composer and queued tray, and
  refined startup timers, follow-up queuing, ACP prompt handshakes, and
  `Cmd+1..9` session quick-jump (#1856, #1857, #1859, #1860, #1862, #1863,
  #1869, #1871, #1872, #1873, #1875).
- Updated Settings and Home UI: added Notifications, Environment, CLI Project,
  and embedded Give Feedback sections alongside refreshed Home screens, plus
  Remote Dev Proxy and Resident Agent Personas UI (#1870, #1874).
- Security and voice groundwork: wired live 1Password isolated environment
  handles with hardened secret approval and added local ONNX voice runtime
  support (#1876).
- Reliability fixes: restored checkbox focus order in the chat link chooser,
  kept the active local share button visible in the calm header while keeping
  Share accessible in Session actions, and fixed APFS permission ordering
  during OpenSSH payload installation.

## 0.2.58

- Compact sidebars: Home and Search moved into the sidebar title bar,
  archived sessions moved out of every project tree into one **Archived**
  sub-view (filter, unarchive, delete), an idle status bar collapses and a
  live usage chip appears only when quota data is live. The right panel's
  **+** hub is a single row of section buttons with a **More** menu and
  arrow-key navigation, and the collapsed bottom terminal dock is on by
  default with a one-click hide button (#1850).
- Automations: local runs can have a **Run timeout (minutes)** (1–1440) and
  fail cleanly when they exceed it; a new **Once** schedule fires a single
  time on a chosen date and time. Skills, Automations and other workbench
  pages share one column width without scrollbar flicker (#1851).
- Settings search is now one input in the navigation rail; results show in
  the sidebar with live controls while the open settings page stays visible
  on the right (#1853).
- Cloud workspace Files, Git, Agents, Ports and Terminal traffic now goes
  through the unified workspace RPC client with cached diff summaries
  (PRO-614). Self-hosted fixes: the Docker Compose runtime gets writable
  `HOME`/`TMPDIR` under a read-only root and a POSIX-shell relay healthcheck,
  the NixOS module takes secret files as runtime paths so they never land in
  the Nix store, and the serve image points at the right source repository.
  `ssh_fleet` path and bootstrap tests pass on Windows (#1852).

## 0.2.57

- Image attachments now reach structured agents: images sent to ACP, Claude,
  Codex and Pi stdio sessions are forwarded as native image blocks (with an
  archived-path fallback when the agent doesn't advertise image support),
  image-only prompts no longer fail with `Empty prompt`, and ephemeral macOS
  drag-and-drop files (screenshots, drag promises) are staged before they
  vanish (#1841).
- ACP sessions that the provider lost (`Session not found`, corrupted thought
  signature) are rebuilt automatically once, and **Retry** after such a
  failure no longer hangs (#1845).
- Pinned running-steps checklist above each live turn, fed by `update_steps`,
  Claude `TodoWrite`, Codex `update_plan` and ACP `plan` updates, with a
  full-width live activity bar; ACP shell steps show their human-readable
  summaries. Deleting an organization now retries once after a stale sign-in,
  and only offers "Open cleanup settings" for cleanup errors (#1844).
- Fixed a startup and update-handover race where opening a terminal or
  changing sessions right after launch with Bots on failed with
  `person_required`: runtime calls now wait for the window to finish
  registering (#1838).
- Appearance: **Font size** now actually scales the whole app (12/14/16 px
  stops), stacked Appearance rows lost their extra 208 px of spacing, and
  Advanced Settings gained Chat layout, Conversation width, a Context and
  quota indicator and Screen reader mode (#1842, #1843).
- Settings badges show the selected value instead of "Your value", and
  Models → Agents keeps its agent list readable when scrolled, with a themed
  scrollbar, edge buttons and wheel scrolling (#1840, #1848).
- Onyx workbench polish passes across Home, Customizations, Chat, the right
  panel, Bots, Issues and Automations: native selects replaced by Onyx
  controls, a compact file tree, localhost port chips on the browser start
  page, the Ask-Question card, calmer sidebar typography, hover and status
  dots, a Settings dialog with focus trapping and a narrow-window drawer,
  truncating right-panel tabs with wheel scrolling, and fixes for stuck
  toasts, a stuck composer tooltip and narrow-window dictation overflow
  (#1835, #1836, #1837, #1843, #1846).
- Screen reader mode no longer lets inactive tabs paint over the active one
  in WebKit; the Orchestration settings sub-tabs no longer overlap scrolled
  rows; wide and full conversation widths leave room for the prompt map
  (#1847).
- Local Rust release builds use thin LTO (shipped binaries still build with
  full LTO) and Windows links with rust-lld (#1839).

## 0.2.56

- Generic ACP Swarm MCP and worktree git support: attached TerminalX's built-in
  MCP server (`manage_swarm`, `post_message`, `read_board`, `swarm_wait`, and
  workspace tools) across all structured ACP agents via session config, and
  automatically exposed the repository's shared `.git` directory in ACP
  `additionalDirectories` when working inside a git worktree (#1831).
- ToS-safe Antigravity quota usage reader and UI: reads Antigravity quota
  strictly through the official `agy` CLI (`agy usage --json` with automatic
  fallback to `agy --print /usage --output-format json`), caches per account
  with isolated OAuth staging, and surfaces Antigravity quota windows, live
  reset countdowns, and manual refresh in the status bar, usage popover, and
  Settings → Agents → Antigravity (#1832).

## 0.2.55

- Fixed Codex `turn/start` failing with `unknown variant 'danger-full-access'`
  by sending camelCase `SandboxPolicy.type` variants (`dangerFullAccess`,
  `readOnly`, `workspaceWrite`) on `turn/start` while keeping kebab-case
  `SandboxMode` strings on `thread/start` and `thread/resume` (#1830).

## 0.2.54

- Right-panel UX overhaul: opening the right panel now lands directly on the
  `+` launcher Hub (instead of auto-opening Checks or Changes), selecting a
  file from the right panel opens it in a top-level right-panel file tab
  without replacing the chat pane, and opening Terminal launches directly
  into top-level `Terminal 1`, `Terminal 2`, ... tabs with no splash
  screen or nested tab bar (#1827, #1829).
- Cleaner session startup and top-bar context handoff: replaced the
  `"Starting the session"` startup box with a minimal shimmering `Working`
  status line, moved Context Handoff out of the composer model picker to a
  dedicated top-bar button beside Open In, kept the right panel closed on
  New Session entry, and kept `/swarm` launches and worker inspection inside
  the right panel without cluttering top workspace tabs (#1826, #1828).
- Calmer notifications and compact alerts: suppressed both bottom-right
  in-app toasts and OS desktop banners on task completion (keeping the left
  sidebar unread dot, dock badge, and completion chime), clubbed waiting and
  error alerts cleanly above the status bar with hover expansion, and moved
  local runtime notices into the same compact bottom-right alert stack
  (#1824, #1825, #1826, #1827, #1828).
- Experimental `New worktrees from remote main` toggle (enabled by default)
  to fetch and branch new default-branch worktrees from the latest remote
  main without mutating the main checkout, falling back cleanly when offline
  (#1826).
- Fixed false-positive timeout recovery banners during active structured
  stdio sessions and long-running tools, tool label flicker on hover and
  reused call IDs, runaway thinking timers, unified 5-stage collapsible turn
  headers, collapsible Settings Projects list, and hidden Orchestration runs
  toggle (#1824, #1825).

## 0.2.53

- Unified permission-mode dropdown in both active chat and new session
  composers across Local, Paired Machines, BYOC, and Cloud VM workspaces,
  replacing the separate Bypass toggle and secondary mode chip with one
  calm selector listing Plan, Ask every time, Auto, Accept edits, and
  Bypass (#1822, #1823).
- Structured ACP and Antigravity reliability: fixed permission approval
  handling, automatic session recovery after cancellation, final reply
  persistence on turn completion, receipt confirmation on "Retry in a new
  chat", and native Bypass/Turbo and Accept-edits mapping (#1820, #1821).
- One-click SSH machine auto-pairing, hardened loopback-only SSH fleet
  transport, host-key verification, automatic Keychain token recovery,
  remote folder browser, sidebar SSH host shortcut, indented Machines
  project tree, and fixed remote Files tree and phone QR relay (#1793,
  #1795, #1796, #1803, #1804, #1805, #1810, #1811, #1812, #1819).
- Bidirectional project and workspace transfer between local and paired
  SSH machines, preserving uncommitted edits when launching a transferred
  session (#1815, #1816, #1817, #1819).
- Unified calm chat, Session Overview menu (Review, Modified Files, Pull
  Requests, Subagents, Background Tasks, Goals, Artifacts, Uploads), and
  `/`, `;`, and `@` pickers across local, SSH, and cloud composers (#1794,
  #1813, #1814, #1818, #1820).
- Collapsible "Worked for" timeline rows with human-readable command
  leaves and scrollable leaf output cards, `/swarm` support in New Chat,
  and grouped titled Settings cards (#1792, #1793, #1798, #1799, #1800,
  #1801, #1802, #1806).
- Paired phone filesystem and git RPCs, viewport-clamped dropdowns with
  visible scrollbars, DutiesCalendar and narrow CloudSchedulesDialog
  layout fixes, and modal/swarm/dock polish (#1781, #1790, #1791, #1797,
  #1807, #1808, #1809).

## 0.2.52

- Codex tabs no longer share one Codex server across different tabs, so
  every tab's commands and TerminalX calls run with its own session,
  control token, permission mode and ports. The startup warm-up no longer
  leaves an identity-less server for the first tab to claim. Settings'
  Re-check now finds a CLI installed in a PATH folder added after launch
  (#1789).
- Bypass mode works the same across every agent, including Gemini 4 Neon
  over ACP, and can be switched while a session runs (#1777). The
  composers show a Bypass toggle and a microphone button again (#1778),
  and a non-default permission mode or the follow-up mode while the agent
  works shows as a chip (#1788).
- New conversations that fail to start bring back the whole form (issue,
  pull request, branch, folder and automation choices) in the right
  project, never over another draft. A session that was created stays
  open with its unsent first message when automation fails to start, and
  Send waits until the session exists (#1784).
- Session header: the Git shortcuts (`⌘⇧Y`, `⌘⇧C`, `⌘⇧L`, `⌘⇧M`), Open In
  (`⌘⇧O`) and a `+` for new tabs work again in local sessions. The Status
  bar setting controls the status bar again, sidebar rows show a dot for
  needs you, error and working, and the account menu sits next to
  Settings (#1783).
- Right panel: "Move to dock", "Show setup log", Run actions and machine
  terminals show the bottom dock again, and a closed tab no longer comes
  back (#1782). Diffs are hidden by default in chat and the right panel,
  behind a Show diff toggle (#1779).
- Swarm worker tabs no longer take focus or flood the tab strip; worker
  tabs are recognised by the app, not by their title, and each worker has
  an Open tab button under Members (#1785). Zooming the hive graph keeps
  every worker reachable (#1788).
- Automations: Linear `{{identifier}}` and `{{description}}` are filled in,
  weekdays follow the scheduler (1–7, Sunday = 1) with the days spelled
  out, and every cron form the scheduler accepts can be saved (#1786).
- Settings: the interface font and the new Default / Low / Strong contrast
  setting are kept after a restart, and search is a button on every tab.
  Home lists recent and found projects again, and cloud drafts can dictate
  (#1788).
- Chat: copying a `/swarm` prompt keeps its options, shell rows join
  continued lines and show the folder they ran in, and screen readers hear
  "Working" while tool calls are folded (#1788).
- CI and layout check fixes (#1780, #1787).

## 0.2.51

There is no 0.2.50 release: its build was stopped before publishing, and
its changes ship here.

- Onyx polish: the sidebar shows quiet one-line session rows under a
  `Projects` header, with the status bar hidden by default and a Settings
  button at the bottom left; the workspace stays in place behind the
  dimmed Settings dialog (#1764). The right panel shows only the tabs you
  opened, with a vertical `+` launcher and the bottom terminal dock hidden
  by default (#1765).
- Home, Welcome, New Session and empty chat share one quiet composer;
  extra controls such as worktree, issue, permissions, attachments and
  voice move into its `+` menu (#1766). Settings, Appearance,
  Customizations and the command palette get a calmer layout, with legacy
  themes and `settings.json` under Advanced Settings (#1767).
- New conversations open at once: the session and your first message
  appear in the same frame while the agent starts in the background, and
  views load ahead of time (#1768). Agent CLIs are found without spawning
  a login shell each time, and Codex keeps a warm server ready, so
  sessions start faster (#1769).
- Swarm opens as one calm column with Overview, Board, Members, Graph and
  Raw tabs (#1771). In chat, `/swarm` prompts show as a plain bubble, tool
  calls fold into one "Working" row, and the composer footer loses its
  shortcut hint (#1772). Swarm worker tabs no longer flood the session tab
  strip (#1773).
- Sidebar and right panel: row actions appear on hover without shifting
  the row, focus rings and the resize handle are no longer clipped, and
  narrow widths no longer cut off content; Automations editor fixes
  (#1775).
- Chat: the prompt map is a rail of dots with previous and next buttons
  (`Alt+Shift+↑` / `Alt+Shift+↓`) that show running, failed and waiting
  prompts, plus fixes for turn actions and narrow panes (#1776).
- Narrow windows no longer overflow the held follow-ups tray or the
  dictation status (#1770).
- Fixes for failing tests, Clippy warnings and CI layout checks (#1773,
  #1774).

## 0.2.49

- Onyx workbench: a new look across the app. Onyx Dark and Onyx Light
  themes, an inset shell, a legible type scale with open-licensed fonts,
  pill controls and thin scrollbars that stay visible (#1757). The sidebar,
  Home composer, chat and swarm cards and the right panel follow it; the
  right panel gets a `+` hub for opening Swarm, Review, Terminal, Files,
  Browser and other tabs (#1760). Settings opens as a centered dialog with
  nine sections, and every existing setting stays reachable; Automations,
  Customizations and the command palette match it (#1761, #1763). The
  terminal, built-in browser, editor, Files tree, Quick Open (`Cmd+P`) and
  the Add Project dialog are restyled too (#1762).
- Chat, composer, voice bar and 1Password secret approvals get calmer
  styling; the notifications-off notice no longer covers other cards
  (#1753). Code and diff views get new syntax colours and diff statistics
  (#1752).
- More agents: Google Antigravity (Gemini 4 Neon) with website sign-in or
  an API key, Pi, OpenRouter, more ACP agents and the ACP Registry (#1750).
- Agent picker: readiness checks for all 24 agents run in parallel, so the
  menu opens without a stall, and agents that are not installed sit under
  "More agents" (#1755).
- Chat sessions started from the Dock or Finder find agent CLIs again,
  instead of failing with "No such file or directory" (#1751).
- Swarm Mode: a wake queue that survives crashes, swarm tools over MCP,
  live worker tabs, and the swarm uses the tab's own agent and model
  instead of a fixed one (PRO-620–PRO-624, #1754).
- Internal: repository rules once written as prose are now executable
  checks, and outdated docs were removed (#1756).

## 0.2.48

- Swarm Mode: agents in a run share a live message board, an `@mention`
  wakes the agent named, each works in its own git worktree, and `/swarm`
  starts one. The run view gains Swarm Board and Task DAG tabs (PRO-614,
  PRO-615, PRO-616, #1747).
- Workspaces: local and cloud workspaces go through one RPC client with an
  offline replica cache; previews of `artifact://` links open sandboxed, and
  a loopback proxy reaches a remote machine's dev servers (PRO-614, PRO-615,
  #1747).
- Browser: pick a rendered React component and attach its source
  `file:line` to a note (PRO-615, #1747).
- Voice Mode: talk with an agent hands-free in the composer, with the reply
  spoken back, on the desktop and the phone (PRO-617, #1747).
- Updates: canary rollouts, guards against downgrades, signature and ARM64
  checks before installing, and stray agent processes are cleaned up on
  Linux; Settings → About shows the rollout (PRO-618, #1747).
- Secrets: an agent can ask for a 1Password `op://` secret, which you approve
  in the chat; scoped DPoP tokens; Docker, Compose and NixOS packaging for
  self-hosting (PRO-619, #1747).
- Phone: an open desktop window no longer rejects the background runtime's
  cloud sign-in refresh ("This request does not belong to the current
  desktop attachment") (#1747).
- Computer use can observe and operate TerminalX's own windows; turn it off
  in Settings → Experimental → Computer Use on TerminalX. Password managers
  stay blocked either way (#1748).
- Settings → About no longer crashes with "e.trim is not a function" when
  the app's version comes back in an unexpected form (#1749).

## 0.2.47

- Chat: a structured chat engine for Claude Code (stream-json), Codex (a
  pooled app-server) and ACP agents, with recovery of a reply that was cut
  off and a stall watchdog. Switching a tab between Chat and Terminal and
  the legacy PTY mode are now behind Settings → Experimental, off by default
  (PRO-606, #1742).
- Faster turns: checkpoints are taken after a turn in the background, git
  work goes through a three-lane limiter, Codex's help and version output is
  cached, and a context-limit stop offers "Compact in place" (PRO-605,
  #1742).
- Sign-in: re-authenticating a local account is no longer blocked, a chat's
  recovery banner signs in inline, and a Claude sign-in that keeps failing
  stops retrying instead of looping (PRO-610, #1742).
- Notifications: clicking one focuses its session, the app tells when macOS
  alerts or Focus hide them and links to System Settings, sounds are
  coalesced, and the pane flashes its rim (PRO-607, #1742).
- SSH machines: add a machine from `~/.ssh/config` in one click; TerminalX
  deploys its runtime there, signs agents in through a relay, and fails over
  between machines (PRO-608, #1742).
- Phone: code and diff viewers, copyable code blocks, notifications
  dismissed on one device are dismissed on the others, and an offline cache
  of sessions (PRO-609, #1742).
- Up to four panes side by side, each keeping its width (#1746).
- Built-in MCP server: agents can create, prompt, rename and archive
  sessions with the tab's own token (a tab cannot prompt itself), and ACP
  agents now get the server too (#1746).
- Browser: pick a page element and attach its selector, text and HTML to a
  note (#1746).
- Behind Settings → Experimental, off by default: custom ACP agents added in
  Settings and approved in a native dialog, Cursor, read-only Jira issues,
  Slack direct messages and mentions that wake bot duties, and GitLab merge
  requests through `glab` (#1746).
- Settings: Agent tools over MCP names all eleven built-in tools (#1741).
- Cloud desktop: a whole XFCE session with a panel, menu, wallpaper, file
  manager and terminal, with Chrome and the terminal side by side; the
  terminal now opens with the runtime's shell (PRO-206, #1738).
- Dependency updates: `cookie` 0.18.3 (#1740) and `ws` 8.23.0 (#1739).

## 0.2.46

- Skills: install a skill from a Git repository (#1735).
- Start screen: below Recent projects, up to five repositories that Claude
  Code and Codex already work in on this computer, added as a project in one
  click (#1735).
- Built-in MCP server: five read-only tools list projects, sessions,
  worktrees and issues, held to the same rules as the `terminalx` commands
  they mirror (#1734, #1735).
- Editor and diff view highlight eleven more languages: Go, Java, C and C++,
  YAML, TOML, shell, SQL, Ruby, PHP, Swift and Kotlin (#1732).
- Windows and Linux: about 35 more strings say "this PC" or "this computer"
  instead of "this Mac", and Clippy and the test build pass on Windows
  (#1733).
- Relay: a runtime whose relay connection went silent after a network
  change, NAT expiry or relay restart now notices and reconnects, and the
  phone recovers faster (#1736).
- Cloud desktop: while a workspace is still installing the desktop
  programs, the Desktop tab says it is being set up instead of "Not
  available in this workspace image" (PRO-206, #1737).
- Codex app-server tabs: a cloud browser approval card that timed out no
  longer sends a stray answer or leaves the tab on Waiting (PRO-209, #1730);
  a model route switch keeps its mark until the old connection ends and
  announces the move only when it worked (PRO-310, #1731).
- Phone on Android: connect to a computer paired on the local network, Paste
  Image from the + menu, a notification icon, a dark splash screen and themed
  icon, long choice lists in a sheet, and Dictate only where speech
  recognition exists (#1727, #1728, #1729).
- Phone: "Waiting for your PC…", "your Mac…" or "your computer…" by the
  paired machine's system instead of always "Waiting for Mac…" (#1728).
- First-run and Windows fixes (#1732); Python tests run on Windows, and the
  docs cover the Android phone build (#1729).

## 0.2.45

- Phone: saved sessions open straight away while the connection to the Mac
  catches up, with cached summaries and transcripts shown instead of an
  "Updating…" wait, and the connection log records transport, handshake, list
  and first-page timings (#1685, #1724).
- Phone: queued follow-up messages appear in order in paired-Mac and cloud
  chats and stay visible until they are delivered (#1686, #1725).
- Cloud workspaces boot, resume and attach faster: the relay wakes as soon as
  a session changes, polls quickly during boot, and recovers at once from a
  stale connection after a VM resumes (#1721).
- Faster app start and lighter hot paths: the first JavaScript bundle is
  about a quarter smaller, the code editor and highlighter load on demand, and
  settings, session index and checkpoint reads are cached (#1721).
- Security hardening: hook handlers fail closed if they crash, a shell
  command injection in binary lookup is fixed, the encrypted relay refuses a
  forward-secrecy downgrade, sandboxed HTML gets a strict inner CSP, and
  external links are validated (#1721).
- PDF artifacts render with a built-in viewer instead of an embedded frame
  the content security policy blocked, and cloud mirror and skill files open
  through a confined file opener (#1722).
- Workspace SSH now ships OpenSSH 10.2p1, and the Windows build signs its
  inner executables (#1722).
- CI: fixes for the failing checks on main, much faster runs, and no CI on
  pull requests (#1720, #1723).

## 0.2.44

This release brings Phases 2 to 5 of the product roadmap into the app (#1719).

- Composer: an options menu, model search, favourite model slots, default
  output styles, live Plan and Fast mode switches, local prompt snippets,
  smarter paste, and an optional rich composer with inline chips. The `@` menu
  includes terminal output, sub-agents and linked directories, the `/` menu
  lists Codex commands and skills, and the composer shows MCP server status.
- Chat: plans are approved from a plan card, question cards answer from the
  keyboard, tool calls and sub-agent runs have their own cards, a chat can be
  forked into a new tab or workspace or renamed in its tab, and messages gain
  copy, retry, read aloud, transcript export and expand all.
- Command palette: richer session rows, tab results, saved filters and the
  session's Git and pull request actions.
- Git and pull requests: agents can create pull requests, commit and push, and
  pull the latest changes. The app follows the repository's merge methods,
  shows and merges stacked pull requests (Graphite stacks are experimental),
  and adds diff navigation keys and an on-demand review with its own model.
- Projects: per-repository base branch, remote and agent prompts, a repository
  icon picker, and a choice of worktree folder and branch removal defaults.
- Appearance: accent colour, nine code themes, a Tufte Markdown style, app
  zoom, code font ligatures, terminal typography, colour vision modes, low
  contrast and reduced motion.
- Settings and app: send key, follow-up, notification and sound settings,
  keeping the Mac awake while agents work, Full Disk Access guidance, a remote
  control switch for paired devices, shortcut search and a cheat sheet, back
  and forward navigation, zen mode, a diagnostics page with redacted export,
  and clearer update failures with retry and manual download.
- Tools: TerminalX workspace tools over MCP for new Claude Code and Codex tabs
  (on by default), session artifacts, screenshot annotation in browser tabs,
  Open in menus for installed editors and terminals, a configurable terminal
  scrollback limit, new-tab presets, GitHub token sign-in and Linear sign-in.
- Teams and cloud (each appears only where the server enables it for the
  organization): plans and billing, organization sign-in, invitations,
  presence, mentions and nudges, shared setups and MCP servers, team
  artifacts, workspace sharing and access, organization automations, Amazon
  Bedrock and organization model routes, managed compute, cloud desktop and
  browser, SSH editor access, preview links, mirrored-folder sync, moving a
  cloud workspace to this Mac, and workspace links.
- Bots (experimental): short windows keep the chat readable, and custom bot
  chat titles survive new turns.
- Fixes: the composer's context ring shows the percentage once on Codex and
  shows it on Claude (#1717), and the "Needs attention" card no longer stays
  on screen while the agent keeps working (#1718).

## 0.2.43

- Security: a whole-codebase audit's 60 security findings are fixed. Agent
  tabs get a per-tab capability token bound to their session, tab and
  permission mode instead of the runtime's master token, and runtime
  handover, stop-all and attach need the owner's window. Repository agent
  settings (`.claude/*`, `.mcp.json`, `.codex/*`) are trusted per repository
  and content hash instead of automatically. Agent file reads and writes stay
  inside the workspace, bots imported from elsewhere start with their duties
  off, bot chat tokens move to the Keychain, and the window's content policy
  loads images only from known avatar hosts. Release builds sign the updater
  archive in a separate step, so build scripts never see the updater key
  (#1701, #1714).
- Performance: the audit's 86 performance findings are fixed across the
  runtime, Git and worktree handling, networking, the desktop window and the
  phone app (#1701, #1714).
- Accessibility: 62 UI fixes. Dialogs and popovers handle Escape and focus
  correctly, destructive confirmations focus Cancel, the browser and editor
  no longer trap the keyboard, permission cards no longer take focus onto
  Allow, sidebars resize from the keyboard, and colours meet WCAG AA
  contrast. On the phone, sheets have a 44-point Close button and answer the
  accessibility escape gesture, and Codex sign-in can be left while offline
  (#1715).
- Push notifications: the phone registers for APNs and FCM when signed in
  with notifications allowed, and the Mac, or a headless server, sends a push
  that carries no session content when no phone is connected over Relay or
  the local network. Tapping it opens the right tab (#1681, #1682, #1716).
- Tab strip: the terminal view switch and the way back to chat are icons
  instead of text, with their tooltips and labels kept (#1687, #1688, #1694,
  #1695). The macOS menu bar item shows the TerminalX logo instead of "TX"
  (#1690, #1696).
- Composer: an attached screenshot is kept when you switch to the terminal
  view and back (#1689, #1693). The Changes tab no longer flashes "Loading
  changes…" every few seconds when there are no changes (#1662, #1663).
- Phone app: a text size change shows on every tab without a relaunch
  (PRO-601, #1659).
- Updates: the app reads its update feed from the `terminalx-ai/terminalx`
  repository's releases (#1714).
- CI: pull requests no longer run macOS jobs and finish in about 5 minutes;
  main, nightly and manual runs keep the full macOS coverage (#1713).

## 0.2.42

- Runtime updates: the runtime picks its own moment to hand over. It waits,
  holding nothing still, for an instant with nothing under way; if none comes
  within 15 s it holds new control commands back (not refused) for up to 30 s
  at a stretch, while hooks and the desktop's own requests are still
  answered. The handover now starts as soon as an update installs, before the
  relaunch. A runtime refused as busy is asked again after 15 s, then 30, 60,
  120, up to 5 minutes, instead of every few seconds. Nothing sits over the
  composer while a runtime is handed over: the status bar chip says so.
  Updates from 0.2.41 or earlier still depend on the old runtime's own
  handover, so they get the backoff and the quiet UI, not the convergence
  (#1636, #1639).
- Windows and Linux: TerminalX can be installed, signed in to and updated.
  Windows gets a per-user installer with no admin prompt; Linux gets
  AppImage, deb and rpm packages and keeps sign-ins in the system keyring.
  `terminalx://` links reach the running window, the window has its own
  controls, and Claude Code and Codex install on Windows with their official
  installers. Each system has its own update feed, so the macOS feed is
  unchanged (#1645).
- Machines: a computer signed out and back in as the same person shows up
  again under "On your account" in Add a machine. Registration refusals are
  retried when they are transient, logged, and shown in Settings → Account,
  and the empty state names the account's address (PRO-598, #1640).
- Phone app: **Delete account** in Account opens a page that lists what will
  be deleted, what is kept for a while and anything that has to be done first,
  stops running cloud workspaces, and schedules the deletion after 14 days
  (PRO-584, #1634). The access code page and account deletion no longer
  refuse to send because of a stale "offline" reading (PRO-603, #1647).
  Cancel on the GitHub sign-in prompt no longer signs the phone out
  (PRO-600, #1644). At the largest text sizes, signed-out headings stop
  growing and Sign in stays reachable, including on the Cloud tab on an
  iPhone SE, and a text size change shows without a relaunch (PRO-599,
  PRO-601, #1643, #1646).
- Tests: the GitHub transport privacy test hands frames read during a
  handover to the replacement, as #1630 intended (PRO-589, #1635).

## 0.2.41

- Phone app: works on Android. Every tab shows its icon and label; with six
  tabs, New session moves to a + on the Sessions header. Fields stay visible
  above the keyboard, workspace actions open in the app's own sheet, sign-in
  finishes once instead of twice, and "sound off" notifications go on a quiet
  channel. The desktop now says "the TerminalX phone app" (#1631).
- Startup incident banner: it sits in the bottom-right notice column and can
  be hidden. Hiding is saved on the incident, so it stays hidden after a
  restart, and the banner comes back only if the incident gets worse (it
  escalates or reaches more panes). Recovery no longer waits on permission
  cards in unrelated tabs, so an incident that passed its health probes now
  clears (PRO-575, #1633).
- Runtime updates: when a handover is refused, the update notice and status
  bar show the wait, its reason and the attempt count, and the log names the
  request that held the hook bridge. Hook messages over 8 KiB sent during a
  handover are no longer lost (PRO-589, #1630).
- Tests: Local VM tests reuse one fake helper per kind, so macOS's first-run
  check no longer makes them miss deadlines at 16 test threads (PRO-513, #1632).

## 0.2.40

- Windows: TerminalX runs on Windows. Sign-in CLIs and Git commands it starts
  end with the app, shortcut labels follow the platform, and permission cards
  notice when their hook goes away. Bots and Local VM are off on Windows,
  where they don't run, and read-only commands ask on a card there instead of
  running by themselves (#1529, #1535).
- Every OS: the app names the computer, its secret store and its file manager
  the way the system does (Mac, PC or computer; Keychain, Windows encrypted
  store or secret store; Finder, File Explorer or File Manager). Agent and
  GitHub CLI install hints give each system's own command. Features a system
  can't run, such as dictation, keep-awake and the secure key dialogs outside
  macOS, are shown off with the reason. A failed read in Issues, Git and
  changes, and Cloud now says so with **Retry** instead of showing an empty
  list, and unsent text whose save fails is kept and retried (#1613, #1629).
- Safety: a render error shows a "could not show its window" screen with
  **Reload** instead of a blank window, and a startup failure shows the reason
  instead of quitting silently. Approval cards no longer take focus while you
  type in a terminal or editor. **Keep** on a turn's changes asks first, since
  undo is gone after it, and checkpoints warn when a turn's undo is about to
  be pruned. New macOS setting **Option key is Meta in terminals** (on by
  default). Terminals get a UTF-8 `LANG` when none is set, the browser
  profile folder is owner-only, and on the phone one unreadable saved host no
  longer wipes the list (#1576).
- Relay: a Mac with a phone revocation or an expired pairing code still
  waiting for Relay no longer loses its Relay connection a second after every
  connect. The runtime sent those revocations with a field Relay does not
  accept, and Relay closed the connection for it; they are now sent as Relay
  expects, and a request Relay would close the connection for is refused on
  the Mac instead. If Relay refuses the connection again and again, TerminalX
  waits longer between tries, up to 30 minutes, and Settings → Devices says
  so. Relay's reason for closing is now in the log and in
  `relay-diagnostics.json`, and a failure that repeats no longer pushes older
  records out of that file (#1595).
- Chat hides the Second opinion footer button by default, including after an
  update. To show it again, turn on **Settings → General → Second opinion
  button**. You can still ask another agent to review a turn from its **…**
  menu (#1522).
- Chat: Claude's `/clear` ends as "Conversation cleared" instead of
  "✕ Stopped after 0s", and native Codex turns `/clear` down in the composer
  instead of raising an agent error (#1593).
- Notifications, including "agent finished", now stack top right under the
  tabs, so they no longer cover the composer or the last turn's footer
  (#1502).
- Command palette: **Move to section** opens on the session's section. It
  could open on **Remove from section**, so Enter took the session out of its
  section (#1555).
- Local runtime: a repository with many worktrees no longer keeps about a
  dozen `git worktree list` processes running at all times. Sessions are
  found with one listing per project, and at most four run at once (#1603).
- Cloud workspaces: when a workspace's machine was deleted at the provider,
  desktop and phone say so and offer **Delete workspace** and **Create new
  workspace** instead of **Retry resume**. Its session reads "Unavailable"
  with the reason instead of "Connecting…" forever, stops retrying, and a
  queued prompt says it won't be delivered. The server now reports such a
  machine itself, without a resume first (#1590, #1592, #1602).
- Cloud Codex tabs: a substituted model is named by its display name, and a
  new cloud tab no longer sends a Codex model pinned on this computer that
  nobody picked (#1591).
- Orchestration: a piece no longer goes to the lead with "No top model of
  Claude Code is installed (fable)" while Fable is installed. The lead's own
  model counts as installed, a Claude tier resolves to a listed version of
  its family, and a "not installed" message says which model list it read
  (#1604).
- Bots (experimental): hand-offs, tells, answers and mentions in a bot's chat
  are cards in the transcript (PRO-539, #1507). A new **Hand-offs** page
  under Bots shows one thread for each chain, with **Stop** on each open step
  (PRO-540, #1504); under 820 px wide it shows the list or one thread
  (PRO-572, #1585). Hand-off cards say what the sender is to the receiver,
  and when the sender has less access (PRO-571, #1584). Finished hand-offs
  leave the strip above the chat, and an open one is one line (PRO-520,
  #1500). The "+" in a bot chat's header is gone (PRO-533, #1503).
- Bots (experimental): a bot can move to a cloud workspace or another machine
  and back with its role, memory, duties and items, and the workspace wakes
  for its duties and sleeps when idle (PRO-482, #1508). Each bot conversation
  works in one place, personal or an organisation, and its memory, items,
  sessions and workspaces follow that place (PRO-483, #1505). A check-back
  set to "when a worker reports" also wakes the bot when the run's lead
  reports, a run worker reports or is blocked, or a `--report` session from
  the same chat reports (#1601).
- Phone: set up TerminalX Cloud from the phone. First-run setup and creating
  an organization (PRO-527, #1512), connecting a compute provider (PRO-528,
  #1509), signing agents in (PRO-529, #1510), launching, stopping and
  deleting a workspace (PRO-530, #1511, #1501, #1506), connecting GitHub and
  choosing repositories (PRO-537, #1586), a first task at launch (PRO-547,
  #1527), **New conversation** and **Add agent tab** in a running workspace
  (PRO-548, #1526, with the runtime side in PRO-546, #1524), and the beta
  access code screen after sign-in (PRO-551, #1561).
- Phone: fixes from a full pass of the phone flow. **+** on the Cloud tab can
  choose the organization, large text sizes no longer clip buttons, titles
  and badges, and the signed-out Machines screen shows the TerminalX logo
  instead of "TX" (PRO-554, #1578, #1583, #1587, PRO-578, #1605).
- Development: CI runs only what a change touches, runs Rust tests under
  nextest, runs the WebKit checks on Linux in parts, and pins Rust 1.100.0.
  Flaky Rust and WebKit tests were fixed at the cause (#1515, #1517, #1520,
  #1521, #1523, #1525, #1528, #1530, #1531, #1534, #1536, #1540, #1543,
  #1557, #1558, #1575, #1577, #1588, #1598, #1599, #1611).

## 0.2.39

- Bots (experimental): a bot whose session is running no longer reads
  "Quiet". Its sidebar row and the Bots page's **Doing now** say
  "Working · <the chat or duty it is on>", with its runs' workers counted
  ("· 2 workers"), or "Waiting for you · …" when a session of its is stopped
  on you, and go back to "Quiet" when the turn ends, with no reload. Both
  were a fixed "Quiet" for every bot that was not paused. On the phone's Bots
  tab a bot with a running session and no work item in progress was shown as
  quiet too; it now says what the session is on (PRO-515).
- Shortcuts: on macOS, Switch light and dark is now ⌥⌘T, as designed, and
  Reopen closed tab moves to ⌥⇧⌘T, the keys it already had on Windows and
  Linux. Elsewhere light and dark stays Ctrl+Alt+Shift+L, since Ctrl+Alt+T
  opens a terminal on GNOME and Ubuntu. Keys you set yourself for either are
  kept (#1131).
- Bots (experimental): a bot works in cloud workspaces with the access it has
  on this Mac. A session that works for a bot may start a cloud session,
  prompt it and resume its workspace, where before every one was refused. A
  bot with full access runs there with permissions bypassed; one that asks
  before outward actions is held to Ask every time, and one that reads and
  reports to plan, whatever mode it asks for. A change to a bot's access
  reaches its cloud sessions at their next prompt or resume. A paused bot is
  still refused, and so are another computer and starting an issue pipeline
  (PRO-514).

- Bots (experimental): a bot's chat rows ("Chats with", "Started by", "Duty
  runs") have the sidebar's session actions: right-click or ⋯ to rename,
  pin, archive or delete, and double-click to rename. A renamed chat shows its
  new title everywhere, and closing a chat leaves you on the bot's page.
  Deleting the chat a hand-off was being worked on now tells its sender
  instead of leaving it "working" for ever (PRO-521, #1484).
- Bots (experimental): fixes from the role and memory review. The window's
  cached key is read again from Keychain after 60 s and wiped when dropped;
  undoing an old memory change lands where the notes are kept now; two
  organisations whose ids differ only in case are told where earlier notes
  were left; `forget --line` counts lines in the file's own bytes (PRO-512,
  #1486).
- Bots (experimental): window consent fixes. With Bots off no Restart runtime
  offer is made; a registration without the window's proof is validated
  before it changes anything and cannot unseat a window a handover carried
  over; an unanswered proven registration fails after two tries (PRO-508,
  #1488).
- Phone: turning off public callers now closes connections already open
  from public addresses, including ones still pairing or serving a shared
  session; phones on private addresses stay connected (PRO-495, #1485).
- Phone: a failed resume no longer shows a spurious "Connection lost" or
  starts a second connect loop, and a cloud tab's layout is pruned only once
  the runtime's own agent list has arrived (#1375, #1379, #1480). A cloud
  session whose history is reset during its first subscription replays the
  new history, and the phone's open list replaces the 45 s recently-read
  rule when prefetching (#1398, #1381, #1492).
- Machines: Machine Files keep literal backslashes in relative Unix paths
  (#1263, #1481). A machine's pull request push goes to exactly the
  destination that was checked: the push runs from a private copy of the
  config, while the checkout's pre-push hook still runs in the checkout
  (#1393, #1394, #1491). Checkouts whose names end in a space are verified
  and served correctly (#1264, #1262, #1267, #1494), and every place that
  reads a path Git prints now strips only the line ending (#1495, #1497).
- Sessions: a `!command` echo matches only a whole shell record, a resent
  prompt retires its lapsed echo, and a lapsed card a resend retired is
  marked delivery unconfirmed (#1383, #1385, #1386, #1377, #1483).
- Sessions: Undo's checkpoint RPC is tested end to end, leftover cleanup
  waits for a pending pull request, and forking a session whose worktree is
  gone recovers from the recorded checkout identity (#1399, #1382, #1228,
  #1493).
- OpenCode: editing its key no longer rewrites `auth.json` when nothing
  changed, and the final check runs just before the rename (#1374, #1373,
  #1391, #1482).
- Agent configs: a refused linked skill folder names the resolved folder or
  why its link can't be read, and a failed copy removes the empty folders it
  made and names any left (#1376, #1396, #1490).
- GitHub connect polls for its own 30-minute budget instead of an assumed
  server lifetime (#1370, #1371, #1407, #1479).
- Tests: flaky send-cost and Codex stand-in tests fixed, and a layout check
  waits for the link dialog's entrance (PRO-334, PRO-488, #1487, #1489).
- Mobile app 0.1.3 (build 4) (#1476).

## 0.2.38

- Bots (experimental): a chat-app link code is shown only to the window that
  made it: an agent tab's read of the bot's channels says only that a code
  waits. Unlinking a chat now asks for you, as linking does. Wrong codes are
  counted per chat, so a stranger who finds the bot cannot use up your tries,
  and a word that only looks like a code is not answered. Connecting another
  Telegram bot in place of the first no longer drops its first messages and
  button presses (PRO-509).
- Mobile: the Bots tab, pinning from the phone and the Pinned section's
  cloud projects, and the phone's prefetch of recent conversations now reach
  the Mac. Their calls (`bots.*`, `sessions.pin`, `cloud.pins`, `cloud.pin`,
  `sync.prefetch`, `sync.prefetchTargets` and `configuration.resolve`) were
  missing from the list of what a paired phone may call, so the Mac refused
  each one ("not available to this paired device") before it was handled,
  since they were added. Reads are open to every paired phone; answering or
  pausing a bot and pinning stay with a phone allowed to drive (PRO-510).
- Bots (experimental): message a bot from Slack or Telegram. Connect your own
  Slack app (Socket Mode) or Telegram bot in Settings → the bot → Channels,
  then link a chat by sending it the one-time code shown there; messages from
  any other chat are refused. The owner's direct messages reach the bot's home
  chat, a group's or channel's its own chat, and the bot's reply goes back
  where it was asked. Duty reports and "Needs you" questions go to your linked
  direct chats, the answers as buttons (a run's approval stays in TerminalX).
  "Also sends to" beside the home chat's send button forwards its replies
  there too. Tokens are kept in the store, readable by you alone, never in the
  bot's settings. WhatsApp needs a relay and stays off (PRO-481).
- Bots (experimental): the week calendar of duties starts on the first day of
  the week of the system's region. Too many duties at one time to read side
  by side show "+N more", which lists the rest. The grid is keyboard-driven:
  the arrow keys move between hours and days, Enter adds a duty at the hour,
  and Alt (Option) with the arrows moves a block still to come, Enter saving
  it. A deleted duty's past runs stay on the weeks they ran, dimmed and named,
  and open its kept run log. A run that goes on past midnight carries on as a
  second block on the next day (PRO-499).
- Sidebar: a quick chat is no longer a project of its own named by its
  session id. It is listed under Chats by its title, saying in its tooltip
  where it runs (its scratch folder, or the folder it was pointed at); one
  pointed into a listed project's folder or one of its worktrees is listed
  under that project, and with orchestration on, one another session started
  joins its parent's project, where it nests (#1464).

- Mobile: the Sessions list has a Pinned section, after Needs you and before
  the projects, holding what the Mac pinned: its sessions, out of their
  projects as on the sidebar, in the sidebar's own order when it is in its
  custom order and newest first otherwise, and the workspaces of cloud
  projects pinned on the Mac, with a cloud mark. A pinned session waiting on
  you stays in Needs you only, with a pin; under Working and in a search
  pinned sessions keep their projects and their pin. A long press on a row
  pins or unpins it on the Mac (a cloud workspace's project, also from the
  Cloud tab), and the row moves once the Mac has confirmed; a phone that may
  only watch is told no. Pinned cloud projects are now kept by the app rather
  than a window's preferences, so the phone reads and changes them too; those
  pinned before are moved over once (#1403). A pin an older build of the app
  sets afterwards is moved over on the next launch too, rather than dropped;
  one entry that could never be pinned no longer stops the others moving; the
  sidebar says when the pins could not be read, with Try again; and pins are
  kept for at most 100 organizations (PRO-510).
- Bots (experimental): below Full access a bot asks before it fetches a web
  page (`WebFetch`), at Read and report as it asks before a report: the
  address can carry what it read off this computer, and the card shows it. A
  paused bot, and its look around or memory tidy, fetch none. Web searches
  and a connected server's resources still count as reads, and the access
  picker now says what each level lets through, the web included (PRO-496).
- Bots (experimental): a bot's Claude Code sessions run no inline `!` command
  of a skill or custom slash command, which runs as it loads with no tool call
  the access gate could see; the command is replaced by a placeholder and the
  skill's text still loads. A help or version flag counts as a read only after
  one of the command line's own groups (not `service`, `update`, `pair` or
  another command of the headless runtime), and a `terminalx` the session's
  path finds in a relative folder (`bin`, `.`) before the app's own is not
  taken for the app's command line. On a bot's settings page the arrow keys
  move between the access levels and Space or Enter picks one, so passing over
  a level saves nothing and the focus stays put while a save runs; two
  sections saved at once no longer refuse each other (PRO-494).
- Automations: an automation that runs on a Linear issue or a pull request
  starts at most 48 runs in any 24 hours, across everything it wakes on, so a
  chain of runs that each make the next event stops there. The editor shows
  "Runs a day, at most" (1 to 1000) beside "New runs per tick", saved per
  automation; ones saved before read as 48. Past it, what was read waits and
  the status says until when (PRO-490). A GitHub issue search has the same
  cap, field and notice; an empty field is the default, and a decimal is
  refused in the editor. A pull request held by its own rate
  limit stays held on a tick the per-tick cap filled, and lets go once it is
  closed; a run's last head is written with its ending.
- Bots (experimental): a bot switches off one of its own duties from its own
  session with `terminalx bots duty-off "<duty>"`. A failed duty run reports
  as the duty does and keeps to the bot's quiet hours; a run with no reply is
  reported, not dropped; a pause while a run's session opens sends it nothing;
  the duty page shows the model its runs use and stays open after Save or
  Duplicate (PRO-492). A comment edited to add a mention wakes a duty, a
  hand-off's work chat counts the passes it was handed with, and a duty's wake
  changed while its bot is paused starts at the save (PRO-503).
- Bots (experimental): the gate on a bot's unsigned GitHub posts also refuses
  `gh pr -R owner/repo comment`, `gh issue --repo=owner/repo comment` and
  `gh pr -R owner/repo review`, and a `gh api graphql` call that sends its
  query with `--input` or reads it from a file (`-F query=@file`), since what
  it sends cannot be read. Whether a bot is at Full access is read at most
  once a second, not on every tool call (PRO-505).
- Bots (experimental): a bot posts on GitHub only signed. At every access
  level its session is refused `gh pr comment`, `gh issue comment`, `gh pr
  review` and `gh api` calls that write a comment or a review, and is told to
  use `terminalx bots post` or `bots reply`. A mention of a bot from the
  owner's account written while one of their bots at Full access was working
  is kept as "not accepted" and asked for again, since the bot could have
  posted it with the owner's login (PRO-502).
- Bots (experimental): a bot's run the owner approves or starts from its Run
  view, rather than from the item's question, no longer refuses the lead's
  later `runs start` with `awaits_owner`; the item records the start and
  closes its question, as "Approve and start" there would (PRO-501). A done
  or dropped item that links the run is left as it closed (PRO-506).
- Issue pipeline: an approved review carries across a merge of main again in a
  worktree with its dependencies installed. The check for a stray
  `.gitattributes` took each ignored folder `git status` names (`node_modules/`)
  for one, so every merge after the final review stopped at "Needs you". Now
  only real `.gitattributes` files count, and one inside a folder no merged
  tree has files in (a package's, in `node_modules`) is skipped (PRO-500).
- Bots (experimental): a lead bot plans and starts orchestration runs. It leads
  a run from a session it starts in the project, then `terminalx bots items
  plan` asks "Approve the plan and start the run?" with a run plan card in its
  chat (pieces, workers, estimate). Only the owner's answer approves and starts
  the run; "Start, but ask before merging" holds the bot's `runs merge` until
  the owner says Merge (`bots items ask-merge`). The item links the run and its
  workers, shows each hand-off with its cost and report, cannot close until the
  run ends, and `--check-back TIME|report` wakes the bot without spending
  anything while it waits. "Started by <bot>" shows the bot's runs with their
  state. Needs Orchestrator runs on too (PRO-476).
- Bots (experimental, off by default): the foundation for AI employees with
  standing roles. Settings → Experimental → Bots turns on the bots' store and
  `terminalx bots list|show|create|rename|pause|resume|delete|pause-all|resume-all`.
  A bot is hired from one of eight bundled role templates with a role and a
  name, and gets a home folder with its `ROLE.md`, `MEMORY.md` and `memory/`;
  deleting it moves that folder, with its record, to `trash/bots/` (PRO-466).
  With the switch on, a Bots section sits above the sidebar's project lists
  (each bot's role, status and where it runs, with a + to hire), and a Bots
  page (⇧⌘J) shows the team table with Pause all and each bot's pause; with
  no bots it offers three roles to hire in one click, and Hire a bot lists
  every role with its duties and skills and asks only for a name (PRO-467).
- Bots (experimental): each bot has a home chat, made at hire, that runs in its
  home folder; its agent is given the bot's role, the newest 200 lines of its
  memory and a few fixed rules each time it starts, so an edited `ROLE.md`
  reaches the next conversation. A bot's view has its header and tabs, with
  Chat filled: its chats and the sessions they started beside the transcript.
  Its chats leave the sidebar's lists, and are never archived for being quiet
  or removed by retention. A bot's sessions, and what they start, run in no
  wider a permission mode than its access allows, and in plan mode while it is
  paused; a paused bot still answers. A resume from the `terminalx` CLI waits
  for the owner to confirm it in the app (shown on the team page and the
  sidebar for a day), and a bot's own sessions cannot hire, delete or resume
  bots, start cloud, pipeline or other-computer work, approve permissions, or
  change sessions through the runtime's calls while they run in its tabs. The
  app places a command in the pane that started it where it can (by its
  process, its session and its terminal) and then ignores the session it
  names; a command it cannot place counts as the owner's only from a terminal
  of the person's own, one whose process has already exited or closed its
  connection is refused, and one that has made itself a terminal of its own
  (`script`, tmux) is not placed. While Bots is on, the runtime's own calls
  that change sessions or terminals are taken from the window (by its
  process and start time, carried across a runtime update), from a session
  no bot works for, or from a terminal of the person's own, and refused
  otherwise. Not held (PRO-489): a bot's process that has left its tab and
  runs code of its own choosing, such as one with a terminal of its own. A bot's work on an agent that cannot
  be given its rules (ACP, OpenCode) is refused at launch.
- Bots (experimental): a bot keeps a list of work items, each with a summary,
  what "done" means, links to its sessions, pull requests, tickets and runs,
  what it cost and an activity log. A bot changes only its own list, with
  `terminalx bots items add|set|ask|check|comment|done`, and cannot mark an
  item done while a line of done means is unmet. A bot that needs a decision
  asks once, with two to four answers and the one it recommends; the owner
  answers from the bot's Home tab, the item's page or the Bots page's Needs
  you queue, by choice or in their own words, and the answer is recorded as
  the owner's and sent to the bot's home chat, never with the bot's own title
  or question: typed words as the owner's, a chosen answer as its number with
  the bot's label fenced as the bot's text. An answer, comment or piece of
  work that cannot be sent waits on the item, is shown as not delivered yet
  with Send again, and is sent as a message once the home chat's agent next
  starts. A question card open in a bot's session waits there too. The Home tab
  lists what needs you, what is in progress and planned, with Give work; an
  item's page has Take it over, Stop this item and, once it is closed, Reopen.
  Needs you counts show on the Bots page, each sidebar row and the Bots
  destination, and a list that cannot be read is shown as an error there. A
  list is bounded in size, its history keeps the owner's entries before the
  bot's, and a bot may add, ask and change states 40 times in 10 minutes
  (PRO-469).
  Hiring, resuming, deleting and raising access are confirmed by the
  TerminalX window on a Mac, which restarts its runtime to do so when needed,
  as pairing does. A resume or more access gives each tab back its own mode,
  within the bot's limit, unless it was set by hand since. Deleting a bot
  stops every session that works for it and archives its chats; turning Bots
  off stops them. A bot's memory reaches its agent as its own notes, read safely
  and capped (PRO-468).
- Bots (experimental): a bot's sessions merge, steer and write to issues
  (`terminalx pipelines auto-merge|act|resolve-conflicts`, `terminalx issues
  comment|create|…`) only when the bot has full access and is not paused; a bot
  that asks first has its owner do them. Its role, memory and rules are capped
  to fit one launch on Linux, a launch too long to make says what to shorten,
  and a csh or tcsh login shell starts a bot's chat. Bots stay off on Windows,
  where TerminalX cannot yet tell a bot's commands from yours. While a bot is
  paused, a script with no terminal (launchd, cron) writes to no issue and
  merges no pipeline either; run it from a terminal. On a Mac only the
  TerminalX window, proved with its Keychain key when it registers, changes
  sessions and terminals through the runtime directly or acts for a paired
  phone or a share. On Linux and servers, `terminalx bots resume` in a
  terminal of your own resumes a bot at once. A Mac window that cannot read
  its Keychain key still connects, says so at once, and Try again proves it
  once Keychain is unlocked; a process with a terminal of its own registers
  as the window only with the key. A runtime started without the key says
  so too. A bot's own week of duties reads on a Mac as its duties do. A
  role saved under the older 32 KB limit is shown whole, with what a
  conversation cuts, and saved once shortened; work items, hand-offs and the
  team brief that would make a bot's launch too long are left out and named
  (PRO-489).
- Settings → Machines: Restart runtime is offered only for the runtime running
  now, restarts only what the window showed, and a failure stays on screen
  when a handover withdraws the offer (PRO-489).
- Bots (experimental): a bot's Role and memory. The owner edits its job title,
  who it reports to and its standing instructions (`ROLE.md`, with a saved
  state, Open in editor, every earlier version and the role it was built from).
  Memory is one dated note per line, kept with the bot, in each organisation it
  works in, or as personal notes; a conversation is given the bot's own and its
  place's, 200 lines in all, and older notes move to `memory/archive.md`. The
  bot writes memory with `terminalx bots memory add|forget|list` from its own
  chat or a session it started (a read-and-report bot too), notes that look
  like secrets are refused, and memory can be switched off per bot. The
  owner's changes to a role or memory, and turning memory back on, need the
  TerminalX window. The screen is the bot's Role and memory tab, and is
  reached from its row on the team page too. Every change, the bot's own and
  edits made to the files outside the app included (found when the Bots page
  or the bot's page opens and before each of its chats starts, one change per
  file), is recorded with where it came from in a change log kept outside the
  bot's home folder, each with Undo (PRO-470).
- Bots (experimental): duties. A duty is an automation a bot owns, listed on
  its bot's Duties tab rather than on the Automations page, and run as the
  bot: on its agent, model and access, in its home folder, with its role and
  memory. Its first check runs before the model, as you, in an empty folder
  of the duty's own rather than in the bot's home; when the check prints
  nothing the run is logged as "nothing new", with no session, no spend and
  no notification. A duty runs once at a time, a run past its timeout is
  stopped, and older run sessions are archived. Otherwise the bot looks, and its reply is reported where
  the duty says: a note in the bot's home chat and a notification, or a note
  in its lead's home chat (Slack, Telegram and a pull request are shown, off).
  A reply of "Nothing new." tells nobody; one that starts "URGENT:" reaches
  the owner's notifications even in the bot's quiet hours. Each duty keeps a
  small note between runs (`duties/<id>.md` in the bot's home). A paused bot's
  duties do not run, and runs that fall due meanwhile are skipped, not run
  late. The Duties tab has the table, today's counts, the log and quiet
  hours; a duty's page has its four steps, its runs, Run now, Pause and
  Duplicate. At hire, the role's scheduled duties arrive switched off.
  Deleting a bot removes its duties, kept with its home in the trash.
  Adding, changing, running or switching on a duty, and quiet hours, are the
  owner's to do from the window (PRO-471).
- Bots (experimental): bots work as a team. From its sessions a bot hands a
  scoped piece of work to another with `terminalx bots handoff --to BOT
  --title … --scope … [--due …]`, and tells one something with `terminalx
  bots tell --to BOT|lead`. A bot hands work down its reporting line, or to a
  bot whose Who can ask lists it with "Can hand off work"; work never goes up
  the line, and messages go only along it. The receiving bot gets a chat of its own
  for the work, under its own access and pause, and an item on its list; it
  answers with `tell --about N` (`--failed` when it could not), and the answer
  reaches the chat the work was handed from. Every message one bot sends
  another names the sender and what it is ("status to Atlas · a bot's words,
  not an approval") in the transcript and in what its agent reads; only the
  owner's own words approve anything. Loops are bounded: no hand-off to
  itself or back to a bot that handed it open work, chains stop at three, a
  failed one is handed again at most twice, then the lead decides or asks
  the owner. Work handed to a paused bot waits until the owner resumes it.
  A card above the chat shows each hand-off's scope, when its answer is due,
  both bots and its state, with a Stop that stops only that bot's work on it.
  A bot's Home shows who it reports to and who reports to it; an item's page
  can hand it to another bot with the owner's note; and a team brief that
  every bot is given in each conversation is written under "Every bot
  reads" in a bot's chat list (PRO-475).
- Bots: each bot has a settings page (PRO-478), reached from the team table
  and from the bot's own view: where it runs (this Mac; cloud and another
  machine come later), its access, the organisations it works in, its
  channels (TerminalX, and the state of the GitHub and Linear connections),
  and who besides you may ask it for work. On top of the mode its access
  holds a bot's sessions to, every tool call they make, including native
  Codex's approval requests, is checked against the access as it is set now:
  Ask before outward actions reads freely and asks you on a card before it
  changes anything or runs a command; Read and report reads and runs only
  commands known to read, asks before a comment or a message, and refuses the
  rest; a paused bot only reads. At every level, and while paused, a bot
  keeps its own notes with `terminalx bots memory add|forget|list`, and is
  refused writes to its own record and the app's settings. Adding an organisation, someone new,
  changed or more able in Who can ask, another agent or model, a rename and
  another place to run are confirmed by the TerminalX window, as raising
  access is, and a runtime that cannot confirm it offers Restart runtime on
  the page; taking any of them away needs no confirming. This is not a sandbox: a bot with full access can still write
  files on this Mac by other means. Agent and model, rename and delete are
  under the page's menu.
- Bots (experimental): a duty wakes on events as well as a schedule. The
  Duties tab's GitHub, Linear, Another bot and Wait until tiles open the
  editor on that source: a pull request opened, pushed, asking for your
  review or failing a check; a comment that mentions the bot, a Dependabot
  security alert, or a failed check on a branch (read with `gh`); a Linear
  issue matching a filter or a comment that mentions the bot (read with the
  Linear key); a hand-off, question or status another bot leaves it
  (`terminalx bots message`, and a duty reporting to its lead leaves one); or
  a URL, a file or a command's output that changes. Each event wakes the duty
  once, and what is there when it starts never does. The first check is given
  the events (`$TERMINALX_EVENTS`) and the agent is given them fenced, as
  information. Events that arrive while the bot is paused wait and wake it on
  resume. A duty wakes at most 6 times an hour and 48 a day, one run at a
  time; what that holds back waits and the duty says until when, and a
  message passed between bots three times wakes nobody. A GitHub mention
  wakes it only from the repository's owner, members and collaborators
  unless you choose anyone, and never from your own `gh` or Linear user.
  Messages go once read; one bot leaves at most 30 an hour, and an unread
  message is never let go to make room. Security alerts are Dependabot's;
  mentions are conversation comments only. Slack, Telegram or WhatsApp and
  webhooks stay off until they have a connector (PRO-472).
- TerminalX runs on Windows 10 and 11: the desktop app, its background
  runtime, Claude Code and Codex tabs, terminals, worktree sessions, undo,
  machines, phone pairing and the headless `terminalx-serve` tools. Named
  pipes with owner-only access stand in for Unix sockets, DPAPI for the
  Keychain, Job Objects and ConPTY for process groups and terminals, and Git
  for Windows' `sh` runs setup, archive and action scripts. Not yet on
  Windows: keeping agents running through a runtime update (an update
  restarts the runtime), Local VM tasks, and the runtime's self-update.
- Bots (experimental): a week calendar of duties. The Bots page's Calendar
  button, and a List | Calendar switch on a bot's Duties tab, show the week
  with one block per scheduled run: ran and did its work, ran and reported,
  ran and found nothing new, or still to come (and failed or skipped when the
  log says so), with a line at now. Duties that wake many times a day, and
  those that wake on events, are counted per day in two rows on top. It is
  read from the run logs and the schedules, in your time zone, so it agrees
  with both. Filter by bot, step between weeks, click an empty hour to add a
  duty there, or drag a block still to come to move its duty's time. Beside
  it: what is next today, the week so far, the key and quiet hours. Days a
  duty's log no longer reaches back over say "history not kept" and the
  totals "at least"; a move says what changed, with an Undo (PRO-473).
- Bots (experimental): a bot proposes work by itself. Each bot has two
  built-in duties, on from hire. Look around (08:00 to 20:00, every four
  hours, with an optional focus line) reads what changed and suggests work;
  while it looks it may only read, enforced in the session's hooks, and an
  action it tries anyway is refused with a note to suggest it instead. Its
  suggestions are on the bot's Home tab, each with why, Start (an item you
  asked for, sent to the bot as your message, so it begins) and Dismiss,
  under a line saying when it last looked, what it suggested and what was
  refused. Tidy memory (nightly) merges duplicate notes and removes
  contradicted ones as one change with one Undo. A free check skips either
  when nothing has changed, logged as "Nothing new" with no model run. The
  Home tab's right column also shows Up next, the bot's next duty runs
  (PRO-477).
- Bots (experimental): the bots on the phone. While a paired Mac has Bots on,
  the phone gets a Bots tab: what needs you across every bot first, the
  newest question answerable from the list with its recommended answer, then
  the team with what each bot is doing, and Pause all. A bot's page has Home
  (its questions and open work), Chat, Duties and Role, with Pause or Resume
  in its header. A question opens as a sheet with the recommended answer on
  top and room to type a reply. Each new question notifies the phone while it
  is connected, under the Questions choice; its buttons answer it and a tap
  opens the sheet over the bot's home chat. An answer from the phone, from the
  list, the sheet or a notification, goes through the same route as the
  app's, the Mac's own `bots.answer` for a paired phone that may drive, which
  no bot's session can call. With Bots off the phone is as it was (PRO-479).
- Bots (experimental): Pause and Pause all say what they stopped. Pause a bot
  from its header or its sidebar row's menu, and every bot from the Bots page
  or with ⌥⇧⌘P from anywhere (⇧⌘P stays the markdown preview's). A pause
  records where it came from and what the bot was doing. A run's worker
  finishes the step it is on, then takes plan mode; no new worker starts in a
  run a paused bot leads. Due scheduled checks are skipped, events wait at
  their source, and work handed to it and your answers on its items are kept
  and used on resume, each once. A message to a paused bot is answered, and
  the answer says it is paused. With every bot paused, the Bots page shows
  who paused them, from where and when, what is working, what needs you,
  what is held and what was spent since, each bot's state and what is held
  for it, with Resume one by one and Resume all (PRO-474).
- Bots (experimental): GitHub and Linear are a bot's channels. A bot posts
  its review or finding on a pull request, a comment on a GitHub issue, or a
  comment on a Linear issue with `terminalx bots post`, through your `gh`
  login and Linear key; each post ends with a line saying which bot wrote it
  on your behalf, and a review never approves. Mention a bot as `@<slug>` in
  a pull request, issue or Linear comment and it starts a conversation with
  it, listed under "Chats with <bot>" with where it came from; the bot
  answers in that thread with `terminalx bots reply`. You and the people in
  its Who can ask (known by the GitHub login you give them, and on Linear by
  their email) are accepted; anyone else's mention, and a bot's own post,
  starts nothing. What people write there is a request, never an approval.
  The bot's settings list what reached it and what it posted (PRO-480).
- Stats & usage is a Settings page (Personal, after Machines), with Refresh
  at the top right. The status bar menu, a session's cost link, the Stats
  shortcut and ⌘K open it there. The main window's Stats view and General's
  Usage row are gone, and a window that last showed Stats reopens on Home
  (PRO-463, #1417).
- Settings menu: Projects and Organizations are one closed row each, with a
  count, under "Projects & organizations". An organization opens to its own
  pages, filtered by your role, with breadcrumbs; links, search and messages
  open the right group (PRO-464, #1418).
- Automations: a First check script runs through `/bin/sh` before any session
  is made. No output gives a "Nothing new" run with no session, output is
  added to the prompt, and a failure or timeout fails the run. The editor has
  a First check section with Try it, and the runs list shows nothing-new runs
  in a neutral colour (PRO-484, #1425).
- Automations wake on new Linear issues and on GitHub pull request events:
  opened, new commits pushed, review requested from me, a check failed. Each
  source keeps its own record of what it has seen, starts from now, backs off
  on errors and says when it can't be read. The editor has both triggers,
  with a live preview of what matches (PRO-485, #1426).
- Codex: a resumed session no longer stops at "Working directory · resume".
  Codex is resumed in the current directory, so the message that resumed it
  goes straight in. If Codex does draw a list of choices, the held message
  says the agent is asking a question in its terminal, and is sent once it is
  answered (PRO-462, #1414).
- Terminal prompt cards: the card for a CLI's own in-terminal question is
  taken down when its CLI stops, exits or leaves the terminal, also after a
  restart. It shows while the pane keeps redrawing instead of waiting for
  quiet, and an answer is refused while a hook's request is open (PRO-460,
  #1422).
- Pairing: "window consent key is missing from Keychain" after the app adopts
  an older runtime no longer stops Create pairing code. The app relaunches
  that runtime with its own key when nothing would be cut short; when work is
  running it names the work and offers Restart runtime. The offer reaches the
  window when an account grant makes it, and what would stop is read again
  before the restart (PRO-486, #1428, #1431).
- Headless runtime: a setting for where it listens. Relay only is the
  default, callers from the public internet are refused unless allowed, and
  an existing install is asked once. Pairing by code goes through the relay,
  and the runtime shows when it runs as root or with sudo (PRO-487, #1434).
- Runtime releases carry the version their binary reports, so the install
  one-liner and `terminalx-serve update` accept the download and offer newer
  releases (#1424).
- Machines: the session header's Create PR on a branch the machine never
  pushed uses the verified push, as the PR panel does, so no commit reaches a
  `pushurl` or `pushInsteadOf` destination before it is checked (#1421).
- Mobile: the Sessions header's machine name opens a Switch machine list:
  paired machines with their state, a check on the one in use, offline ones
  dimmed, and Add a machine. Machine actions moved to a "…" button, also
  opened by a long press on the name, and gained Disconnect (PRO-465, #1416).
  The mobile app is 0.1.2, build 3 (#1420).
- Composer: in a narrow chat the toolbar wraps instead of running Attach,
  Dictate and Send off its edge. The footer and the microphone alert stay
  inside the chat, and a bot's run plan card leaves room for the chat at
  760×520 (#1473).
- Bots (experimental): window consent hardening. An unproven window gives way
  to the proven one and serves nothing while Bots is on, and serves again
  once Bots is off. Stale recognitions are cleared, a replaced Keychain key
  offers Restart runtime, a proven registration that timed out is retried,
  and the errors say more (PRO-507, #1468, #1471).
- Bots (experimental): hand-offs. Work the owner stopped cannot be handed
  again as a new hand-off for 24 hours, and the refusal says so; after that,
  recurring work such as a daily duty's hand-off goes on. A title with no
  letters or digits is never matched, and a question no longer drops out
  while its tab is held (PRO-498, PRO-493, #1453, #1456).
- Bots (experimental): Role and memory fixes left from review, among them
  the app's own archive move, undoing it, the retry after a runtime restart,
  line numbers in a memory over the read limit, and topic files with spaces
  or non-ASCII names (PRO-491, #1474).
- Bots (experimental): calendar fixes. A run that began and was stopped reads
  "Stopped before it finished". A block is as tall as its run went on, cut at
  midnight. The week label says its year outside this year. The timers stop
  while the window is hidden. "History not kept" covers a day only when it is
  true of every duty drawn. A block dragged away and brought back opens
  nothing. An older runtime is offered Restart runtime (PRO-497, #1442).
- For contributors: `docs/BOTS.md` maps the Bots work and its rules (PRO-459,
  #1433). The calendar's WebKit check clicks the hour cell and confirms all
  168 hours take a click (PRO-511, #1475), the machines break check applies
  again (PRO-504, #1452), and Linux CI is on GitHub's runners after a trial
  on Instabox (#1448, #1460).

## 0.2.37

- Cloud and machine sessions catch up with local ones: the shared tab strip
  with the runtime's agent tabs, shells and split panes, layout saved per
  viewer (#1362); Fork, Reset and turn checkpoints (#1388); second opinion,
  agent handoff and Retry in a new chat (#1401); the held follow-ups tray and
  Send now on a queued message (#1412); any-file attachments, the # PR list
  and dropped files attached rather than mentioned (#1410). Queued cards on a
  sleeping cloud tab wait for its checkpoint history before matching
  delivery (#1395).
- Claude Code's own in-terminal prompts (such as the compacting offer) show
  as a chat card answered with the CLI's keys, or an Open terminal card when
  the prompt can't be read (PRO-460, #1413).
- Composer: attached files show previews: image thumbnails that open the
  viewer, and cards with type, size and a text snippet, also on the sent
  message (PRO-461, #1411).
- Orchestration runs (experimental): a session that leads no run looks like
  any other session. The Run | Lead chat strip and the Idle pill no longer
  show on it; Go → Run View (⇧⌘O) opens the page that says how to start a run
  (#1404, #1405).
- Queued prompts: a stale lapsed echo is retired after a resend or a
  conversation reset, so a later identical prompt no longer inherits its
  card (#1365). Claude shell records are recognised with the same strict
  grammar on the Rust and TypeScript sides (#1366).
- Phone: the phone closes with its own codes and the Mac records why a
  connection ended (#1353); a disconnect on the Mac stops live output even
  mid-request (#1355), and the revoke acknowledgement goes out before the
  close (#1397); a stream's opening snapshot arrives before its deltas
  (#1351); the backpressure tests tell falling behind from a write timeout
  (#1369). Prefetch keeps the open transcript's sync checkpoint and skips
  conversations the phone has open (#1368), runs one bounded worker per
  connection (#1402), and asks which conversations the Mac will prefetch so
  cached ones get only new events (#1409). The transcript cache reclaims
  chunks orphaned by interrupted writes (#1364).
- Phone support reports keep each connection path's typed cause when all
  fail (#1378), and a credential refusal ends that pairing's report access
  (#1359).
- Machines: PR publish refuses unless every push URL Git would use is the
  verified origin (#1387); a nested project's session can no longer claim
  its parent's PR (#1352); a pending PR creation can be reconciled by URL
  once the PR is merged or closed (#1361) and protects its worktree from
  bulk cleanup (#1367); PR associations keep GitHub Enterprise repository
  locators (#1274).
- OpenCode: Connect and Disconnect re-read auth.json before writing, so a
  refreshed sign-in is not reverted (#1354); Disconnect works for hand-made
  servers, also offline (#1406, #1408); a saved custom base URL is kept on
  reconnect, and clearing it warns (#1400, #1380).
- Agent config copy validates an existing skill folder even without
  SKILL.md (#1356) and reports files already written when a copy fails
  (#1384).
- GitHub connect no longer expires a waiting attempt by the desktop's wall
  clock (#1360). Organization deletion reads the server's 401 as a sign-in
  refusal (#1350).
- Cloud scheduled tasks: the fresh-workspace and single GitHub-event
  automation editor is back (PRO-228, PRO-231, #1357).
- Tests and CI: the glass-mode check renders the real RecoveryBanner
  (#1358); the WebKit layout job gets 50 minutes and its session-start and
  machine-screen checks were fixed (#1372, #1363); a capability-list test
  reads the slice declaration (#1415); close_open_turn documentation moved
  to the right function (#1392).

## 0.2.36

- Machines: operate TerminalX on another computer from this desktop (PRO-338,
  #1266). A machine session runs its project's Setup and Run scripts on the
  machine (PRO-403, #1198); shows its branch, diff size and the Git button
  with Create PR, push and merge in its header (PRO-404, #1192, #1248); opens
  Files and Changes on a worktree outside its project (PRO-405, #1191, #1252);
  removes its worktree on the machine from the desktop, also after its PR
  merges (PRO-406, #1190, #1249), and links PRs it had on the desktop when
  you opt in, keeping withdrawn links withdrawn (#1272); attaches files other than images
  (PRO-407, #1197); and shows cost and the agent account, with Continue in a
  new tab and Fix check errors (PRO-408, #1195, #1250). Headless machines are
  listed and paired on the phone (PRO-359, #1251). Machine script runs keep
  their exit order and retention limit (#1222), Files keeps a session's
  subfolder root (#1220), and workspace removal has more coverage (#1221,
  #1234).
- Checks is its own panel tab, with a header button to fix failing checks,
  "Waiting for N checks" instead of Blocked, logs in a centre tab and errors
  that say why (PRO-394, #1062).
- First run and Home are three numbered steps: agent, project and permissions
  (PRO-399, #1170).
- Confirmations use the app's own dialog, with a Sign out dialog, a Discard
  dialog that names the file, theme preview cards and macOS key order
  (PRO-400, #1177); Quit confirmations too (PRO-455, #1193, #1253).
- Session start and composer: the first message and its attachments show at
  once after Create, with the designed session menu, composer controls and
  model picker (PRO-397, #1229, #1261, #1205); attachment previews have
  refined Markdown typography (#1205).
- Phone: live phone access moved into a Device tab at the lower right, with
  per-phone Disconnect, and stays visible where the dock is hidden (#1180,
  #1184). The runtime serves phone relay connections when no window is open
  (#1236, #1241), and a retired registration closes its forwarded connections
  (#1243). A resume that fails during runtime setup no longer leaves the
  workspace saying "This workspace has stopped." (#1188). The Cloud tab lists
  workspaces of every registered provider (#1175) and no longer hides an
  accessible workspace (PRO-456, #1186).
- Pairing: on a desktop-launched runtime, a detached agent can no longer pass
  for the window (PRO-369, #1194, #1265); pairing is refused when the window
  cannot be identified (#1233); Keychain failures are reported as such, with
  recovery steps (#1224); the window's key installation has integration tests
  (#1225).
- Guarded commits keep repository, worktree and checkout-path Git
  configuration, including hooks and signing, without promoting repository
  configuration into the protected command scope (PRO-458, #1269; PRO-457,
  #1270; #1278).
- Forks: a session can be forked when its source worktree folder is missing
  and its repository is verified (#1232, #1245), and refused otherwise
  (#1242); turn forks are isolated from Git sessions in the main checkout
  (#1223) and clean up their new worktree and branch when saving fails
  (#1199); the turn-fork notice describes copied quick-chat scratch files
  accurately (#1200); footer wording and the fork-to-tab shortcut no longer
  conflict (#1230). Workspace removal resolves a subdirectory session to its
  checkout (#1235, #1244).
- Cloud: the sidebar lists each agent tab of a cloud session under its row
  (#1174); an untitled Claude tab is called Claude Code (#1179); unknown
  agent IDs no longer resolve to inherited labels (#1189).
- `terminalx sessions pin` and `unpin`, with skill support (#1231).
  Orchestration asks to confirm the files Check and finish adds to a held
  piece (#1217). The Overview rail and Working use live local activity
  (#1219, #1204). An automation run no longer shows Completed while its
  session is still working (#1196). Read aloud is scoped to its session, tab
  and turn (#1201). Local VM bounds worker messages by absolute deadlines
  (#1181).
- Cloud sessions open in the same session view as local ones, with Retry,
  Send again, Git and Share; options a cloud session cannot offer are shown
  disabled with the reason (#1331). A message sent to a starting or busy
  workspace shows as a Queued card with the workspace status under it
  (#1309). A booting cloud runtime is waited for instead of cycling through
  Reconnecting, and the header only moves forward (#1308).
- Phone: sessions and conversations load faster: the Mac sends only what is
  new since the last sync, the phone caches transcripts and loads ten earlier
  turns per tap, and an optional setting lets the Mac send recent data ahead
  of time (#1299). Phone sessions no longer drop within seconds when the
  outbound queue fills (#1300). Resume failures say what failed with a next
  step (#1307). Organizations can be deleted from the phone (#1305).
  Revoking the last phone fences window takeover and clears unused runtime
  account tokens (#1276, #1324).
- Agents: choose each agent's executable, open its settings file, and manage
  OpenCode providers and models behind an Experimental switch (PRO-157,
  #1296, #1343). Copy MCP servers, slash commands and skills between Claude
  Code and Codex from Settings › General (PRO-153, #1295).
- The app reopens the last view on launch, lists recent projects, and opens
  terminalx:// links through one router that asks before creating a session
  (PRO-130, #1275, #1306).
- Chat: Claude Code `!` shell commands render as a shell block (#1330); native
  Codex tab replies no longer go missing behind a stuck Queued card (#1301);
  the transcript and composer show a scrollbar (#1303); question and
  permission cards stay solid in glass mode (#1304).
- Organizations: a settings gear on each organization in the sidebar (#1298);
  installing the GitHub App on an organization no longer ends in
  "Connection canceled." and each failure says why (#1297); the name to type
  when deleting one can be selected and copied (#1305).
- Send scoped server, desktop and mobile diagnostics to support (#1277).
  Headless logout recovers from an expired or revoked pending session with
  `terminalx-serve logout --forget-ended` (#1310). Machine PR creation checks
  the session checkout before recording owned work (#1273). The quit dialog
  ignores forged events from other windows (#1302).
- Releases are built from a release/<version> branch, so merges to main
  cannot stop one (PRO-411, #1280). Phone evidence publication for frame
  22.06-2 (#1279). Fixes for main after the merges of 2026-11-19 and the
  team presence layout check (#1342, #1348).
- Small layout fixes the WebKit layout checks found: a project's Actions page
  has one title and no path, PR conversation headings and small labels are
  at least 12px, the Overview table's default columns fit 1440px beside the
  Views rail, a machine session's port forwards show as expired after they
  close, and a narrow cloud header leaves out an empty port chip (#1271).
- Code cleanups and CI fixes; CI keeps macOS runners for the jobs that need
  them and runs the long suites in parts (#1207, #1213, #1214, #1271).

## 0.2.35

- Machines is on for everyone: work on your other Macs and Linux servers from
  this Mac, with their projects and sessions in your sidebar. Settings →
  Experimental no longer has a Machines switch. Settings → Machines shows how
  to add a first machine and links the new guide, docs/MACHINES-GUIDE.md. Until
  a machine is added the app looks as before, and "Let other computers operate
  this Mac" stays off until you turn it on. Agents can use the machines you
  added through the terminalx command line (PRO-360, #1112).
- Machines: add and remove a machine's projects from the desktop (PRO-351,
  #1054) and from the command line, `terminalx projects add/remove` (#1080);
  forward a machine's ports and open its previews on this Mac (PRO-355,
  #1055); target a machine from the terminalx command line (PRO-356, #1084);
  reach a headless machine from the phone, which now lists every machine
  (PRO-359, #1109); a signed-in machine registers with the relay, so paired
  computers reach it away from home (PRO-368, #1110).
- Operating another computer has a written threat model, boundary tests and
  an activity log of what was done, with Disconnect and Let back (PRO-357,
  #1042). Two-machine end-to-end tests run in CI (PRO-358, #1085).
- Design pass across the app, matching the reviewed designs: the session
  overview table (PRO-385, #1038), the new-session box and Start from rows
  (PRO-396, #1045), sidebar menus, dialogs and toasts (PRO-386, #1049), files,
  terminal and file tabs (PRO-402, #1053), the Changes panel and diff tab
  (PRO-393, #1057), project scripts and actions (PRO-388, #1063), the review
  tab and comments (PRO-392, #1068), the orchestrator run view (PRO-383,
  #1069), the chat transcript (PRO-378, #1072), the share session dialog
  (PRO-390, #1074), the PR panel (PRO-395, #1077), the approval card (PRO-382,
  #1079), chat tabs (PRO-381, #1081), and turn details with context and usage
  popovers (PRO-379, #1082).
- Settings: the designed menu, page header, rows and switches (PRO-374,
  #1075); Account (PRO-375, #1065); Environment variables as compact rows with
  a side sheet (PRO-376, #1056); Appearance, Keyboard shortcuts and Agents
  (PRO-377, #1073); nested project settings pages with a breadcrumb and a
  Settings files page (PRO-387, #1070).
- Sidebar sections have Change icon, Sort by and Collapse, with built-in
  sections for cloud workspaces (PRO-288, #1161); cloud sidebar rows show a
  single session and the owner (#1141).
- Cloud: "Creating the workspace…" shows from the first click (PRO-409,
  #1051); choose how long a cloud VM stays up when idle, including Never
  (PRO-410, #1059); compute has an Environment tab with version rows,
  Activate and an unbuilt-changes bar (PRO-391, #1061); the setup flow keeps
  its coach mark off the composer and offers Fix with an agent (PRO-389,
  #1066); providers come from one registry described by the server (PRO-415,
  #1076), and a platform-credential provider is used without a connect step
  (PRO-452, #1113).
- New session no longer stacks agent setup cards above the prompt box
  (#1083). GitHub and Linear issue tools ask for approval only to delete
  (#1128). Local VM runs its Linux guest owner under its own account, away
  from workers (#1159, #1162).
- Pipelines: a pipeline stops for good when its author tab is gone after a
  restart (#1067), and a review whose branch moved reviews the new head by
  itself (#1071, #1105).
- Held follow-ups and steering: /goal is validated, queue failures are
  explained, and the tray and goal card follow the design (#1058, #1124).
- Fixes from the design review: Mark as unread is disabled on a tab already
  marked unread (#1120); one terminal-view switch per pane (#1123); Home and
  Overview navigation and shortcuts (#1125, #1126, #1160); the cloud quota note
  is reachable by keyboard (#1127); renaming a session title no longer renames
  its Git branch (#1136); action reset is scoped to one action (#1137); script
  edits survive closing Settings (#1138); dropping onto a pinned session keeps
  its section (#1139); linked cloud-compute settings get focus (#1140);
  managed privacy switches use muted amber (#1142); Changes scope lists only
  the current branch's commits (#1144); environment repository and commit
  details for owners and admins (#1145); a too-large diff shows its size and
  Open file (#1146); environment build retry and current stage stay visible
  (#1147, #1148); an unsaved orchestration brief survives a column change
  (#1149); Retry in a new chat keeps images and attachments (#1150); the
  project settings file button no longer opens personal settings (#1151);
  settings search, settings files and Files to copy fixes (#1153, #1155,
  #1156); running tabs keep their login after an API key is removed, and the
  app says so (#1154); Machines and Agents introductions (#1157); an older
  agent prerelease is not labelled up to date (#1158).
- Code cleanups and CI fixes (#1060, #1111, #1119, #1121, #1122, #1129, #1143).

## 0.2.34

- Machines (Experimental, Settings → Experimental → Machines): the desktop
  connects to a paired machine directly first, falls back to the relay and
  stays connected (PRO-345, #1020); each machine is a sidebar section with
  its projects and sessions, and its sessions join the overview with a Where
  column (PRO-346, #1027); Settings → Machines lists, adds, renames and
  removes machines (PRO-349, #1029); an offline machine says Offline, a Mac
  has one icon, and the pairing and settings details follow the design
  (PRO-398, #1033, #1039).
- Machines: open and drive a session that runs on another machine (send,
  steer, stop, decide, its files, git and terminals) (PRO-347, #1036); create
  a session on a machine from the new-session form, including issue starts
  and handoffs (PRO-348, #1044); a machine's own page shows its agents, their
  sign-in state and its resources (PRO-350, #1040); connection states say
  what still works while a machine is away, and the composer holds typed
  prompts until it is back (PRO-352, #1048); version differences are handled
  and a machine can be updated from the desktop (PRO-354, #1030).
- Install TerminalX on your own server with one command, run it as a
  service and pair it from its terminal; the installer checks the release's
  signature first (PRO-353, #1017).
- Agent accounts: sign in to several Claude and Codex accounts and choose one
  per session (#1016), and switch to another account on its own when one
  reaches a usage threshold (#1028).
- Organisations: create one from the app and set it up in one flow (GitHub,
  repositories, compute, environment) (PRO-370, #1023); cloud limits are
  unlimited unless one is set (PRO-371, #1022); a compute provider connected
  at login.terminalx.ai is no longer asked for again (PRO-372, #1021); Create
  in the new-session form starts a cloud workspace at once, without a second
  confirmation (PRO-409, #1047).
- Sidebar rows are named by session title, with compact rows, section and
  project headings, a Pinned group and a View menu for grouping and sorting
  (PRO-384, #1046); the fold chevron no longer covers the project icon
  (PRO-373, #1024).
- Command palette: Move to section is a palette view, actions are one-line
  rows, and the palette and quick-open dialogs keep fixed positions
  (PRO-401, #1037).
- Phone: choose which notifications reach the phone by event, session,
  machine and time (#1013), and the app matches the reviewed designs
  (#1015, #1026).
- Cloud workspaces: the runtime starts where `/home` is closed to it, which
  had made every new workspace fail its bootstrap on 0.2.33's runtime
  (#1034); a Box workspace's first launch is tested as the server sends it
  (#1031); the runtime is released after every green CI on main (#1032); a
  machine's direct endpoints are no longer cached empty (#1052).
- CI fixes after the day's merges (#1035, #1041, #1043, #1050, #1052).

## 0.2.33

- Orchestration runs (Experimental): the run's own lead can take a blocked
  piece of an approved plan over itself, held to the files that piece owns,
  so it no longer waits on a person. Settings → Orchestrator → "Let the
  lead take over blocked pieces" (on by default) turns it off. A late
  report from the old worker can no longer undo the lead's finish. (#1007)
- Orchestration runs decide on their own when a stop needs no person's
  judgment: a verifier with no verdict is asked again, a check that fails the
  same way on the base does not fail the piece, a piece goes to the lead when
  no model is left above its last try, and the run goes on after its usage
  window resets. Each has a switch in Settings → Orchestrator, on by default,
  and the Run view shows these events. (#1008)
- Orchestration runs: queued pieces start on their own once worker slots
  free up, even after a missed completion event (#977); a planned run in a
  project with approval off can be started from the Run view, also after
  editing it (PRO-365, #955); verifier questions and permission requests stay
  answerable and their later verdict settles the piece, and read-only lookups
  accept `head` pipelines and `sed -n` line reads with clearer refusals
  (#971); superseded tries are backed up to a remote branch and archived once
  the run completes, and cleanup treats them as landed (#974).
- Pair two computers with a one-time code and a fingerprint both sides
  confirm, in Settings → Machines (Experimental). (PRO-342, #1002)
- Machines groundwork: the architecture note (PRO-339, #964); one runtime
  serves every project of its machine over one connection (PRO-340, #970);
  send, steer, stop and answer approvals on a machine without the cloud
  mailbox (PRO-343, #969); the runtime accepts paired operating computers
  itself, directly and over the relay (PRO-341, #997).
- Local VM tasks and Linux desktop targets, behind Settings → Experimental →
  Local VM tasks (off by default): a tab can choose the exact computer its
  agent controls, Local VM task cards and Settings → Local VMs. (PRO-114,
  #672) Follow-ups: the guest runtime key reaches only a checked root-owned
  runtime, abandoned tasks record an unknown outcome, finished tasks leave
  the journal and one-shot desktop calls share the admission lock. (#999)
- Phone: answer an agent's question from the phone (#982); the Sessions
  list shows each session's agent status with a "Needs you" section first
  (#998); one list of machines with rename and remove for offline ones, and
  Settings in plain words (#994); one quiet connection state on every screen,
  with held messages sent on connect (#995); the session screen shows what
  the agent is doing, with readable tables and commands (#1003); scrolled
  pages no longer draw under the status bar (#996); the Cloud tab no longer
  opens blank, hides empty organizations and offers a way on from a stopped
  workspace (#1006). A research report on the phone connection's keep-alive,
  reconnect and push notifications is in the repository (#1011).
- Wide Markdown tables in chat scroll sideways instead of squeezing their
  columns. (#1012)
- Show teammates' profiles from their avatars, from a cached organisation
  roster that respects data privacy settings. (PRO-128, #968)
- Working marks keep moving when Pixel raccoon is off (only Reduce motion
  stops them), and draft rows show a pencil instead of "Draft:".
  (PRO-366, #993)
- Cloud workspaces that need attention say why and offer the matching
  recovery on the sidebar row and workspace pane. (#958)
- Continue in New Session lets you choose the project, including no project
  (quick chat), and keeps a matching worktree and its changes. (#957)
- A closed or signed-out conflict resolver no longer leaves its pipeline
  stuck at Resolve: Restart resolver (and `terminalx pipelines resolve
  --restart`) picks it up again. (#972)
- A runtime update that finds the runtime busy retries on its own and says
  what it is waiting for, instead of staying on the old runtime. (#965)
- Quitting after dictation no longer crashes in the speech model's teardown.
  (#966)
- Startup stall recovery keeps its evidence through permission waits and
  restarts, and reports one incident per failure. (#973)
- New sessions no longer show setup details above the composer for an agent
  that is already ready. (#963)
- CI runs in about 22 minutes: the macOS Rust build fits the runner and the
  WebKit checks run in parallel (#956); the editor toolbar WebKit check waits
  for the disabled Copy button (#991).

## 0.2.32

- Attach any file to a message (up to 10), and open attached files from the
  chat in their own tab with preview, source and copy. (PRO-290, #946)
- Stage and unstage changes by file and hunk in the Repository view, and
  generate commit messages from the staged diff. (PRO-266, #927)
- Resolve merge conflicts in the app, one conflict at a time or with the
  agent. (PRO-293, #922)
- Link an open pull request to a session, even one on another branch, so its
  checks and review show in the Branch tab. (PRO-294, #919)
- Show GitHub review threads inline in the diff, list them in the Checks
  panel, and send one or all of them to the agent. (PRO-234, #943)
- Run a project's saved actions from the workspace header, ⌘R or ⌘K, start
  "Run after setup" actions once per workspace, and open preview URLs in a
  TerminalX browser tab. (PRO-363, PRO-155, #943, #931)
- Open file (⌘P) lists recent and changed files first and offers to search
  inside files or include ignored files when nothing matches; All files can
  be filtered. (PRO-298, PRO-296, #940, #931)
- Add view options to the file tab: wrap lines, show whitespace, copy the
  whole file and download it. (PRO-297, #942)
- Search settings from Settings and ⌘K, and copy a link to any setting.
  (PRO-127, #920)
- Per-project settings: the Projects group with General, Environment,
  Actions, Preview URLs and Scripts pages; a project can check out only
  chosen folders in new workspaces; setup and archive scripts resolve through
  layered configuration, and an archive script runs before a workspace is
  removed. (PRO-131, PRO-144, PRO-307, PRO-149, #943, #931, #928, #929)
- Confirm a phone pairing by comparing a fingerprint on the Mac and the
  phone, and show how each paired device is connected. (PRO-314, #923)
- Resetting a chat to a turn can also restore the worktree to that turn.
  (PRO-261, #931)
- Drag sessions into, between and out of sidebar sections, and reorder
  sections. (PRO-174, #931)
- Clearer errors: a copyable error toast, a notice when notifications are
  off, an empty model list with Retry, failed tab opens and closes, pull
  request panel errors, a rename on a detached HEAD and a failed
  comparison-branch switch. (PRO-326, PRO-327, PRO-292, PRO-291, PRO-207,
  PRO-295, #915, #931, #941)
- Whole-word search in files and replace, and short deterministic names for
  sessions started from a long prompt. (PRO-299, PRO-333, #915)
- Make text readable over panels: opaque overlays in glass mode, respect
  macOS Reduce transparency, and raise faint text contrast. (PRO-336, #910)
- Completed automation runs can archive their session. (#912)
- When agents may control cloud workspaces, they can stop one without the
  approval dialog. (#951)
- Sessions an orchestration run starts (workers, verifiers) no longer play
  the attention chime; personal sessions and the run's lead still do. (#950)
- Attention sounds release the audio output after the last note instead of
  keeping it open after the first chime. (#952)
- Applying a comparison change keeps a scope picked during its branch check,
  and worktrees detached at the same commit get a sidebar row each, so
  Create a branch here and Rename act on the chosen worktree. (PRO-367, #949)
- An issue pipeline no longer stops with "reviewer still asks for changes"
  when main is merged in after the final approving review. (#954)
- Orchestration runs (Experimental): orchestrate an issue from its page,
  set budgets to No limit, act on blocked pieces, read workers' reports,
  set tries and effort ceilings, open the run view with ⌘⇧O, name retries by
  their piece and stop workers when a run ends. (PRO-269, PRO-337, PRO-335,
  PRO-361, PRO-362, PRO-364, #911, #913, #909, #921, #936, #937)
- Linux terminal supervisor follow-ups: stop escalation as callers ask, and
  review fixes; macOS keeps its existing stop behaviour. (#467, #935, #939,
  #945)
- The settings watcher reports a change only once the file holds still.
  (#918)
- On Linux, give every terminal and terminal agent a supervisor of its own
  that owns all its processes, including jobs that leave the shell's session
  or outlive the shell. Stop is confirmed only once none is left. Supervised
  terminals go on through a runtime update; one that cannot be carried yet
  holds the update until it can, and is named meanwhile. A Linux system
  without what the supervisor needs opens terminals as before, and says so
  once. (#467)
- Keep a failed or unconfirmed terminal stop owned through retries, session
  and workspace removal, and resource kills, instead of reporting success
  or targeting a terminal that reused its name. (#467)
- Settings files are checked against a JSON schema generated from the app's
  own validator: the user file and local repository file name it in `$schema`
  when the app writes them (an existing one is kept; the committed shared file
  is left without one so older builds do not warn), and `$TERMINALX_HOME/schemas/settings.schema.json` stays current, so
  editors complete keys and flag typos. An error in a settings file names its
  key and line; Settings can show where each value comes from, reset a key to
  its inherited value, and list every settings file a project reads, with its
  Git state and first problem. (PRO-140)

## 0.2.31

- Keep the session's own title in the sidebar while reviewer and helper tabs
  are active. (#904)
- Show token usage and cost per session, and align session status labels
  across desktop and mobile. (#896, #898)
- Show detailed session and pull request status on every sidebar row, and the
  next Git action in the session header. (#821, #825)
- Configure agent API keys from Settings and enforce managed data privacy
  controls across app-owned network and agent activity. (#894, #817)
- Create projects from Quick Start, confirm where a project was added, and
  offer logs and recovery actions when the local runtime fails to start.
  (#892, #888, #889)
- Improve workspace setup scripts, local branch merges, workspace mirroring,
  named run actions, and review comments. (#836, #827, #855, #853, #835)
- Run auto-approved read-only commands outside the user's startup shell.
  (#899)
- Inspect individual CI checks from an issue pipeline and preserve the held
  follow-up queue when leaving the composer. (#890, #886)
- Experimental orchestration runs: a lead plans pieces you can approve,
  workers get a model and effort per piece with escalation on failure, run
  in a limited pool, are verified in a fresh session, and are merged into the
  lead's branch in dependency order; the sidebar shows a lead with its
  workers. (#895, #901, #900, #903, #905, #908, #902, #897)

- Experimental: `terminalx runs merge` brings an orchestration run's accepted
  pieces into the lead's branch. TerminalX does the git work itself, with no
  model: one piece at a time, each after the pieces it depends on, one merge
  commit a piece. A conflict is found with `git merge-tree` before the branch
  is touched and stops the merge at that piece; the run's integration check
  (`integrationCheck` in the plan, else the project's own check) runs after
  each merge, and a merge that fails it is undone alone and names the piece.
  Each piece's command done-checks run once more on the merged result before
  the run is `done`. Nothing is pushed and no other branch is touched. A piece
  that could not be merged goes back to its worker with the conflict as its
  brief (`runs send-back`), is resolved by the lead, or is left out (`--skip`);
  the Run view shows the merge a row a branch, with the same three choices.
  `terminalx runs cleanup --yes` removes the workers' worktrees and refuses one
  with uncommitted or unmerged work.
  Merging holds no worker slot and uses none of the run's budget; having a
  model resolve a conflict does count, and a run past its budget does not
  start one: it waits for you instead and says which limit.
- Experimental: a session can lead an orchestration run. The lead writes a plan
  of pieces (`terminalx runs create --from plan.json`), each with a brief, the
  files it owns, what it depends on and the check that proves it done, and
  `terminalx runs start` starts a worker session for every piece whose
  dependencies are done: its own worktree and branch cut from the lead's, the
  piece's model and effort, and a brief built from the piece. A plan is refused,
  naming the piece, when two pieces own the same file, a dependency loops, a piece
  has no done-check or there are more pieces than the limit (8 by default). A
  done-check is a command run in the worker's worktree or a point for a reviewer
  to confirm; a piece needs a command unless it says why review alone can check it. By
  default a run waits until you approve its plan in the session's new Run view,
  where you can also edit or discard it; no command approves one. Workers start
  in bypass unless the repository or the plan says otherwise, and never push,
  merge or deploy: deny rules are handed to the agent at launch, TerminalX checks
  every tool call, and the worker's git sends a push nowhere. Turn it on under
  Settings → Experimental → Orchestration runs; the limits are in Settings →
  Orchestrator and per repository. (PRO-274)

- Experimental: an orchestration run picks each piece's model and effort from
  the piece's kind. Every piece of a plan names a kind (`search`, `logs`,
  `scoped-code`, `code`, `refactor`, `research`, `review`, `verify`), and a
  routing table gives each kind a model tier and an effort, with one column for
  Claude Code workers and one for Codex workers: small (Haiku, Luna) for
  searching and reading logs, mid (Sonnet, Terra) for bounded changes and
  checks, large (Opus, Sol) for everyday engineering, top (Fable, Astra) for
  refactors and research. The table names tiers, not versions, so a new release
  takes its place; a tier with no installed model falls back to the lead's
  model, and the piece says so. A plan may still name a model or an effort for
  a piece. Edit the table under Settings → Orchestrator, and per repository in
  its own settings.

  A piece that reports `failed` or `partial`, or whose done-check fails
  (`terminalx runs check-failed`), is tried again without being asked: first
  with the failure text and one more level of effort (never past high), then one
  model tier up at one effort level lower. Each try is a fresh worker that is
  told what the one before fell short on, and after three tries the piece is
  blocked and goes back to the lead with what was tried. The Run view shows
  every try with its model, effort, cost and outcome. (PRO-275)

- Experimental: with Orchestration runs on, a lead's workers sit under it in the
  sidebar, whatever worktree they run in, each named by its piece with its
  model's tier and its piece's state mark. Fold a lead and its row keeps what
  matters: pieces done out of total, how many workers are running, a Needs
  approval or Needs you mark with how many wait on you, and a worker's unread
  mark. Hover it for the pieces that are not done. Clicking a lead opens its
  run. The Run view's costs follow each worker's usage as it changes, still
  counting every try a piece took, and set the run's spend against its dollar
  budget; a Needs you list there names a blocked piece, a worker waiting
  on an answer or spend past the budget, each opening the worker it is about.
  Sessions that no other session started look as before. (PRO-281)

- Experimental: an orchestration run no longer starts more workers than the
  Mac can carry. At most 4 workers of one run, and 8 across every run, are in a
  turn at once; the rest queue and start by themselves as workers finish.
  Sessions you start by hand are never counted or queued. A run also keeps a
  budget, by how its workers sign in: dollars on an API key, and on a
  subscription 25 points of a usage window for the run and a level of 85% that
  no window it draws on may pass. Reaching one starts nothing new, lets running
  workers finish their turn, and shows why in the Run view, naming the window
  and when it resets; you can raise the budget, resume, or have it go on after
  the reset. The approval view warns when a run would not fit in what is left of
  a window and changes the limits for one run. A worker with no tool call or file
  change for 10 minutes while its agent is idle is marked stalled and reported to
  the lead; a long build is not a stall. The limits are in Settings →
  Orchestrator, and a repository can set its own budget. (PRO-280)

- Each release also uploads its notarized DMG as `TerminalX-latest-aarch64.dmg`
  and lists it in `SHA256SUMS`, so
  [one link](https://github.com/terminalx-ai/terminalx/releases/latest/download/TerminalX-latest-aarch64.dmg)
  always downloads the newest build.
  The release pipeline (`scripts/release/`, described in docs/RELEASING.md) is
  now in the repository. It publishes nothing unless notarization, stapling and
  the secret scan pass. (PRO-148)

- Branch prefixes and local launch environment can now inherit shared repository
  configuration, local overrides and managed locks. Settings → General → Layered
  configuration shows sources and offers explicit repository saves. Shared values
  require native consent tied to the repository and file contents; changed files
  need approval again. CLI and paired phones can inspect redacted sources. Setup
  and archive scripts and files to copy are not read from the shared file yet.

- Sidebar rows show change counts, command/server activity and the current
  window's unsent prompt previews. Mark rows read or unread from their menu
  (R), archive on hover, and cycle waiting sessions with ⌘⌥L. Unread reminders
  persist per tab and clear when opened on desktop or phone. Renaming a
  conversation also pins its active tab's title, including a previously
  untitled tab, so automatic branch/title changes keep the explicit name.
  (PRO-179, #851)

## 0.2.30

- Open local diffs and pull requests in full-width centre tabs, alongside
  files and terminals. (#826)
- Show Codex goals and token budgets in the chat while keeping chat search
  available. (#856)
- Configure repository startup behavior and files to copy into new
  workspaces from Settings. (#804)
- Wait on several agent sessions at once and read structured worker reports
  with the TerminalX CLI. (#878, #879)
- Preserve each tab's activity state across background runtime handovers.
  (#873)
- Keep private paths and configured model filenames out of recovery
  diagnostics, summaries, and exports. (#875, #884)

- Connect GitHub from the PR tab or Settings → Integrations in an embedded
  sign-in terminal. Pushing a repository without a remote now offers a URL
  field, or creation of a GitHub repository when signed in. Git failures show
  a readable explanation with command output behind **Show details**. Connection
  checks and login target the repository's host after resolving SSH aliases and
  excluding unrelated remotes. Connection failures offer retry,
  failed login output stays available, and repository creation works from linked
  worktrees. PR conversations, check logs, reruns and Fix errors remain available after
  connecting; failed reruns keep their output behind **Show details**. Remote setup
  preserves file filters and folder view in the updated Changes panel. (PRO-166)

- Keep native resend regression fixtures within their existing deadlines by
  removing shell helper launches from the simulated protocol. (PRO-166 validation)

- Keep sidebar New chat conversations in Chats with ordinary retention and
  project linking, while using the shared composer and saved agent settings.
  Branch drafts retain their requested project and advertised source branch.
  Chat Git panels follow the working folder's actual repository status;
  linked chats keep their repository account indicator and refresh control.
  (PRO-173 follow-up)
- A session started with `terminalx sessions create` from inside another
  session records it as its `parent` (`--parent`, `--no-parent`).
  `sessions list --children-of` lists the sessions a session started, and
  `sessions stop --children-of` stops their running agents. (PRO-270)
- `terminalx wait --children-of <session>` waits on every session that session
  started, with `--any` or `--all`, and returns at once when it started none.
  (PRO-328)

## 0.2.29

- Review changes from a turn checkpoint or a single commit, browse files in a
  folder tree, mark files as viewed, and choose a comparison branch. (#854)
- Read pull request conversations, manage reviewers, inspect check logs,
  rerun failed checks, and send check failures to an agent for help. (#829, #831)
- Set a manual session status and use status groups to organize local and
  cloud chats. (#811)
- Improve Native Codex follow-up delivery and recovery after a background
  runtime update. (#865, #867)
- Diagnose stalled macOS child-process startup from Settings, with recorded
  startup evidence and guided validation. (#830)
- Create GitHub and Linear issues with pipeline policy options. (#864)
- Refine chat overlays, image viewing, dialogs, sidebar styling, and the
  post-merge workspace flow. (#868, #876)
- Let explicitly authorized agents inspect and operate TerminalX's own UI
  through a session-scoped grant. Human-only confirmations remain protected.
  (#872)

## 0.2.28

- User settings reload when `settings.json` changes. General shows its location
  and offers to create it. Existing webview preferences migrate into that file;
  downgrading to a build without this support uses its preference defaults,
  because the localStorage copies are removed. The migrated choices remain in
  `settings.json`. Unknown keys and `$schema` survive saves, and an invalid
  field no longer resets valid credentials, permission choices, or other
  settings when the app starts. (Part of PRO-140)

- Keep a checkpoint for each chat turn and reset a conversation to an earlier
  turn, with an Undo option. Reset changes the conversation only; files stay
  as they are. (#843, #858)
- Find text across the chat with Command-F, including messages outside the
  visible portion of long conversations. (#857)
- Manage repository scripts from Settings, including setup and archive scripts
  and their run history. (#808)
- Native Codex can move from chat to its terminal interface while preserving
  the conversation. The transition handles process startup and readiness, and
  reports interrupted transitions without silently replaying prompts. (#819)
- Attention notices wait while the foreground conversation has an approval
  needing a response, keeping approval controls and live terminals usable.
  (#862)
- Settings and sharing get a design update, with settings search, a simpler
  account menu and a pasted sign-in-link fallback. Sharing explains permission
  choices before a link is created. (#852)

## 0.2.27

### Sessions and sidebar

- Group local sessions into your own sidebar sections, across projects, in
  both Group by project and One list of chats. A section has a name, an
  optional emoji and its place in the list. Rename it, change its emoji or
  delete it, move a chat in with the chat's menu (**Move to section**) or ⌘K,
  start a session from its header, and move sections up or down. Deleting a
  section returns its chats to the main list without deleting or archiving
  them. Sections are kept with the sessions on this Mac, and older session
  lists carry over unchanged. Dragging chats between sections comes later.
  (PRO-174, #824)
- The sidebar no longer has a standing **New section…** row above the
  projects. Make a section from a chat's menu (**Move to section → New
  section…**, which also moves that chat in) or with **New local section…** in
  ⌘K. (#840)
- The session dashboard has a **Table** view beside **Board**, remembered
  between visits. All ten columns sort either way, and the sort and the shown
  columns are remembered; both views share search, filters and keyboard
  selection. Status sorts in board order: Needs you, Working, Done, Not
  started, Archived. New filters show archived sessions, sessions started by
  an automation, and sessions by owner ("This Mac" for local ones, the creator
  for cloud ones). Archived sessions stay out of badges and notifications, and
  browsing never wakes a cloud workspace. Large tables draw only the rows in
  view. (PRO-194, #823)

### Environment variables

- Set environment variables for local agents and shells in Settings →
  Environment: your own, plus overrides for a repository that its worktrees
  share. Values are kept in the macOS Keychain and shown masked, with reveal,
  copy (the clipboard item is marked concealed and cleared again) and delete.
  Paste a block to import it, with errors by line number, or import a
  repository's `.env` file after reviewing it. Names like `HOME`, `DYLD_*`
  and `LD_PRELOAD` are refused. A running tab keeps the values it started
  with and offers **Restart to apply** after a change. When the values cannot
  be read, a new tab starts without any of them and says so, and an
  automation or issue pipeline stops with an error before sending its prompt.
  (PRO-144, #807)

### Branch, changes and pull requests

- A design pass on the side panel, sidebar, session header, composer and
  share dialog. The Branch tab now holds Changes: the panel's tabs are Branch,
  Files, Browser and Computer, and Branch has Overview and Changes, reopening
  on the one last shown; every link to Changes still lands there. Autopilot
  moves from the header into the Branch tab, under the next step. Changed
  files show their file-type icon. The sidebar has more room between rows,
  shows a row's age only for its first six days and has a redrawn branch icon.
  The header's New, Terminal, Panel and Share icons are redrawn as one family
  and fill its height; in a header narrower than 360 px they are 32 px wide,
  so the session title keeps its first characters. The line count and the
  Automation label are gone from the header. The composer
  drops the model chip's "latest" tag and offers Commit, Create PR and Run it
  only after the fifth prompt, and the mode moves from a dot on its options
  button to its tooltip and a red or blue shield on the Permissions row.
  Signed out, Share shows what sharing allows and one **Sign in to share**
  button. (#838)
- The PR panel explains a blocked or behind-base branch, failed optional
  checks and merge-queue progress; it and the Branch tab show the queue
  position, checks running in the queue and blocked or locked entries. A
  repository with a merge queue offers **Add to merge queue**. Checks share
  one summary with Required and Optional labels, and deployment statuses link
  to their pages. (PRO-207, #828)
- Read and answer GitHub review threads in the PR panel. The patch view puts
  each current thread at its line, base-side ones in the left column of a
  split view, and lists outdated threads under the diff with their original
  place. Resolve, unresolve, reply, copy a suggestion, or quote the reviewer's
  text into the chat's draft. Thread text loads no remote images and links to
  web pages only. Closed and merged pull requests are read-only. (PRO-234,
  #832)
- Diffs remember split or unified, and wrap, across the workspace, turn,
  uncommitted and history views, with a per-file wrap setting. **Hide
  whitespace changes** compares without whitespace and keeps the text shown
  and copied as it is. Images, SVGs (rendered or as text) and PDFs compare
  side by side with their own zoom and PDF pages; PDFs are drawn without
  running anything in them. Files up to 16 MiB compare locally, and up to
  512 KiB in a cloud workspace. (PRO-226, #833)

### Motion

- The sidebar and the right panel slide in and out instead of appearing at
  once, and the chat beside them follows frame by frame. Opening takes 380 ms
  and closing 320 ms; data-drawn views (Branch, Changes, the file tree) fade
  in as they arrive. A panel already open at launch does not animate, and
  Reduce motion makes it instant. Dialogs ease in and out the same way. (#847,
  #838)

### Native Codex

- Native Codex no longer asks for attention while it is working. A turn
  that ran longer than five minutes was called stalled at every look of the
  watcher, because Codex's own progress did not count as activity, and a
  message sent while Codex was still on its turn (or right after
  interrupting it) was raised as an agent error with Needs attention. That
  message is now kept in the composer with a note to send it when the turn
  ends, and the turn goes on; real silence and real failures still warn.
  Settings → Storage → **Record recovery incidents** (on by default, on this
  Mac only) notes when a warning was raised and cleared, how long it was on
  screen, what was pressed and what became of the turn, as labels, counts and
  times only; it can be exported with sessions named by codes, or cleared.
  (#815, #820)
- A Native Codex turn that keeps producing tool output is no longer called
  timed out after five minutes: the reader now counts that output as
  activity, and a stall the watcher raised is withdrawn when output arrives.
  Real silence and an explicit sign-in failure still warn. (#859)

### Development

- An app whose bundled background runtime is no newer than the older runtime
  it replaces (a development build left running while the version moved) no
  longer hands the runtime over in a loop, dropping the chat's connection
  each time. It logs one warning and keeps the runtime it has. (#841)
- The Linux CI jobs run on the `instabox-medium` runner. (#814)

## 0.2.25

### Getting started

- Install Claude Code or Codex and sign in to it without opening Terminal.
  **Install and sign in**, on the welcome screen, in Settings → Agents and in
  the new-session view, runs the provider's official native installer in an
  embedded terminal (fetched over HTTPS only; no Node or npm needed), then the
  agent's own sign-in in the same terminal, which opens the browser. One setup
  runs per agent at a time, and another window shows it. Installation and login are
  checked again after each step, so every view turns Ready by itself. A folder
  that is not writable, no connection to the provider, a failed download or a
  failed installer each get their own explanation and **Try again**; Cancel
  stops a step without leaving an error. The welcome screen also offers this
  when every installed agent is signed out. The commands to run by hand are
  still shown, now the native installers instead of `npm install`.
  (PRO-152, #799)
- Keep local agent installation and login status current when returning to the
  app, after an embedded sign-in command exits, and every two minutes while
  Settings → Agents is open. Each card's badge and setup instructions now use
  the same readiness check, so they cannot disagree about installation or
  login. The new-chat composer also picks up installation and login changes
  on return, even when its cached agent list still says not installed. (PRO-170,
  #778, #787, #802)
- Return to the welcome screen with **Home** in either sidebar layout or ⌘K,
  even after opening projects or sessions. Open local project, Open GitHub
  project and Quick start remain available there. (PRO-183, #777,
  #788)
- New chat opens the same composer from the sidebar and project menus, and
  creates nothing until the first prompt is sent. Both use the same saved
  agent, model, effort and permission mode, preferring an agent with a local
  login. When neither agent is signed in, setup keeps the draft ready.
  (PRO-173, #780)
- Show the "Enjoying TerminalX?" GitHub-star prompt only after three full
  days and finished work in three different sessions, both counted across
  restarts and updates. It used to appear after the first finished turn of a
  new install. Installs that update to this version wait the same three days.
  The prompt now sits in the sidebar's footer, so it never covers the composer
  or an approval card, and it stays out of the way while the sidebar is
  hidden. (PRO-190, #798)

### Permissions and approvals

- Start new chats in **Ask every time** until you pick another permission
  mode; after that, new chats start in the mode you last picked, as before. A
  mode you already use, Bypass included, is kept. The phone's New Session also
  opens in Ask every time. The New Session and issue start button now shows the
  mode for every mode, not only Bypass. New share links, from Share or
  `terminalx share create`, default to **Read only** with **Approve each
  person** on, so a forwarded link neither drives the session nor joins without
  you admitting them; `--can-drive` and `--no-approve` turn either back on for
  a link. Someone waiting to be admitted shows on the session's Share button
  and raises a notice that opens Share. Automations keep Bypass, as does
  `terminalx sessions create` without `--mode` in a project on this Mac; in a
  cloud project it takes your saved mode, as New Session does. (PRO-162, #791)
- Run read-only discovery commands without an approval card in **Ask every
  time**: `ls`, `cat`, `rg`, `grep`, `pwd`, and `git status`, `diff` and
  `log`, for Claude Code and Codex. Every command in a chain or pipe has to
  qualify; redirects, shell expansions, unknown options and commands that can
  run helpers still ask, and so does a Codex command that leaves its sandbox.
  **Allow read-only commands in Ask mode** in Settings → Agents turns this
  off. A command's card can also allow that exact command for the session, in
  its directory, until TerminalX restarts. (PRO-198, #796)
- Show the diff inside file-edit approvals. A Codex `apply_patch` request, and
  Claude Code's Edit, MultiEdit and Write, now list each file with its lines
  added and removed and the changed lines, marking new, deleted and renamed
  files. Long files fold behind **Show all N lines**, and the diff scrolls on
  its own so Allow and Deny stay in view. A patch that cannot be read exactly
  is quoted whole instead of by its first line. (PRO-156, #784)
- Show each permission request once, and retire it as soon as Allow or Deny
  is confirmed, including answers from the terminal or another card. Late
  duplicate requests stay retired; clicking a stale card explains that the
  request was already answered without submitting another decision.
  (PRO-160, #779)
- Stop a Codex command from showing two identical approval cards when the
  model runs it again while its first card is still waiting. Codex hands the
  turn back to the model once a script has waited for its yield time (30
  seconds by default). The repeat now files no card, whichever approval it
  or the waiting command has reached and however the model words its reason.
  Codex is told the command is already waiting, and the command runs once.
  (PRO-160, #797)
- Ask separately before a Codex command leaves its sandbox. In Ask every
  time, allowing a command no longer also allows Codex to run it outside the
  sandbox. That request gets its own card, which says so and shows Codex's
  reason. Each run of a command is asked about, instead of a repeat in the
  same turn reusing the first answer. (PRO-160, #797)
- Say when a card in Bypass comes from Claude Code's own safety check. Claude
  Code still asks about some calls in Bypass, which looked as if TerminalX
  ignored the mode. The card, the call's tool row and folded summary, the
  phone's card and the background notification now say that Claude Code's
  safety check asked, and mark the description as the agent's. Nothing is
  approved automatically. (#775, #783)

### Chat

- A design pass on the chat. The prompt map scrolls instead of squeezing its
  marks, fades at an edge with more beyond it, follows the prompt being read
  and shows each prompt's send time. The transcript scrolls behind the
  see-through composer. Each turn has one header for its work ("Worked for
  14s · 2 tool calls") and one footer row with its time, and Copy on hover;
  a time line opens a new sitting ("Yesterday, 5:21 PM"). The model chip sets
  the alias tag and the effort apart from the model name. (#790)
- Show the pictures an agent makes. A Codex image generation is a tool call
  with its saved picture, a picture a tool made is drawn in its turn even
  while tool calls are folded, and a picture, video or sound file on this Mac
  that a message names is shown under the message. The phone names these
  files instead, since they are on the computer. (#800)
- Codex file citations (`:codex-file-citation{…}`) are links to their files
  on the desktop and the phone instead of raw text: a file chip for a file
  Codex made, an inline link for a source. A citation in code, or one that
  cannot be read, is left as written. The session header's Automation button
  no longer runs under Share in narrow windows. (#776, #782)
- "Edited" rows for a Codex patch count the lines it adds and removes instead
  of showing +0 −0, so they match the file chips and the turn's totals.
  (PRO-180, #789)

### Browser

- A browser inside the app. Chromium runs headless, and its pages show in the
  app: a **Browser** tab in the side panel shows the workspace's pages beside
  the chat. It is the same browser the agent drives, scoped to the same
  worktree, and picking a page makes it the agent's current page. Clicks,
  drags, double clicks, scrolling, keys and paste reach the page, laid out at
  the panel's size. **Open in browser** hands the address to the default
  browser, and `TERMINALX_BROWSER_HEADED=1` shows the Chromium window again
  for debugging. Not yet: a page's `alert` or `confirm` stalls input until it
  times out, ⌘C and ⌘X copy inside the page only (paste works), and Tab and
  Escape go to the page while it has focus. (#790)

### Branch and changes

- The Branch tab is built around the next step. It reads top down: the
  branch, the one thing to do next in plain words (resolve, pull, commit,
  push, then open, ready or merge the pull request), its pull request, and its
  commits against the branch it came from, each with its author's picture.
  The Repo and PR tabs fold into Branch, and their shortcuts now name it.
  What others pushed is fetched when the tab opens and every five minutes, and
  a project with no remote can merge its branch locally. Uncommitted changes
  and history move to the Changes tab with the commit box; during a merge it
  leads to the merge view (Commit merge, Abort). A worktree records the ref it
  was made from, and its branch is compared with that. (#800)

### Issues

- Starting a session from the Issues page, for a GitHub or a Linear issue,
  stays on Issues instead of opening the session, so several issues can be
  started in a row. A **Session started** notice names the issue and opens
  the session when clicked, one notice per start; the issue's panel shows the
  new session with **Open session**, and the row stays in a filtered list
  until it is refreshed. Cloud projects work the same way. A failed start
  shows its error on the panel, as before. (#785, #801)

### Dashboard

- A chat that was never started is under **Not started** instead of Done.
  (PRO-180, #789)

### Settings

- Settings groups its pages under Personal, Agents & environment,
  Repositories, Admin and More. Repositories lists the open projects: a Git
  project shows its workspace-cleanup override, and a folder project says why
  Git cleanup does not apply. A link to a setting selects and reveals its row,
  organization pages and per-project settings included. (PRO-123, #805)
- Search Settings by section, in Settings (⌘F) and in ⌘K, where **Search
  settings…** narrows the palette to settings and Backspace or **Search
  everything** widens it again. Arrows and Enter open a section; Escape clears
  the search before it closes Settings. (PRO-127, #806)
- Account starts with the essentials; what this Mac shares (its host ID,
  public key and capabilities) is under **Advanced**. The Organizations page
  offers **Create organization** when there is none, with the same setup as
  Account. (PRO-193, #793)

### Menus

- The menu bar has the app's commands. The app menu: About TerminalX,
  Settings… and Check for Updates…. File: New Chat, New Window, Add Project…,
  Open Recent, Close Tab and Close Window. View: the sidebar, right panel and
  terminal, Switch Chat / Terminal, zoom and full screen. Go: Dashboard,
  Issues, Automations and the next and previous session. Help: Documentation,
  Keyboard Shortcuts and Report an Issue…. Each item runs the same action as
  its shortcut and shows your binding, and follows it when you change it.
  (PRO-177, #794)
- Right-click a project, session, tab or file-tree row for the same menu as
  its ⋯ button; Shift+F10 or the context-menu key opens it from the keyboard.
  Elsewhere in the app, right-click no longer shows the web view's Reload
  menu, and text fields keep their editing menu. (PRO-187, #792)

### Relay and terminal

- The relay status in the sidebar explains itself: clicking it says what
  Relay is for and why it is unavailable, reconnecting or not configured,
  with **Retry**. Local terminals and LAN pairing keep working without it.
  Resizing a terminal no longer repeats its prompt line. (PRO-196, #795)

### Command line

- `terminalx sessions create --issue` works with the background runtime.
  It was refused ("Sessions are started from an issue in the desktop
  app"), so sessions an agent started for an issue had no pipeline: no
  review, merge when green or conflict resolution. `--resolve-conflicts` and
  `--no-resolve-conflicts` set automatic conflict resolution apart from Merge
  when green, and `terminalx pipelines resolve-conflicts <pipeline> on|off`
  changes it later; both switches record who changed them in the pipeline's
  history. (#786, #803)

### Development

- Editors for a repository's actions and preview URLs, with a searchable icon
  picker. They are not in Settings yet: they wait for per-repository settings
  (PRO-131) and the action runner. (PRO-155, #809)

## 0.2.24

### Background sessions

- Update without stopping anything. Installing an update used to stop every
  agent and terminal the background runtime ran: a turn in progress was cut
  off, terminals and whatever they ran (dev servers, builds) were killed, and
  each agent started again only when its tab was next opened. The runtime is
  now handed over in place: the newer one takes over its process, with the
  same agents, terminals and processes, mid-turn or not. Turns finish,
  follow-ups queued during them are delivered, permission cards stay
  answerable, output written during the switch is kept, and no tab says
  "Session closed". An agent the handover cannot carry (one driven over its
  standard input and output, such as an ACP agent) is never stopped by itself:
  the app names it, and Restart now stops only it. Restart runtime, for a
  runtime that stopped answering, keeps what it runs the same way, and asks
  before stopping anything when it cannot. Takes effect from the next update
  after this one: a runtime from before this release cannot be handed over.
  (#765)
- Update and relaunch brings the background runtime along in the same step.
  The relaunched app used to keep the runtime it found, older than itself,
  and ask a second time ("TerminalX runtime is older than the app") after
  the restart. Now the update asks first, once. When moving to the new
  runtime would cut something short, the update card lists it before
  installing (agents mid-turn, open terminals, commands their tools left
  running) and offers **Update now**, which restarts them (each agent picks
  up its conversation again when its tab starts), or **Update when they're
  done**, which installs the app now and moves to the new runtime by itself
  once nothing would be cut short. With nothing under way the update just
  installs, and the relaunched app moves to its runtime as it starts. While a
  move waits, the status bar shows the runtime's version and what it waits
  for, with Restart now, even when the status bar is hidden; a floating
  notice appears only when a move failed, with the reason and Try again. An
  update from 0.2.23, which cannot ask first, waits in the status bar the
  same way. (#766)

### Chat

- Keep the chat drawn while scrolling past a long reply. Since 0.2.23 the
  chat draws only the turns near the view, and a reply taller than the 1200 px
  it draws past the view (a big table, long code) could be left out while it
  was on screen: the chat went empty but for the **Latest** button until the
  next scroll. A turn on screen is now always drawn, and the view no longer
  sits over the space that stands in for turns not drawn, scrolling either
  way. (#771)

### Stats & Usage

- Agent work and PRs count again while the app is open. The app took the
  activity-history lock at launch and held it until it quit, so the background
  runtime, which records every turn and PR, could write none of them: agents
  spawned, agent time and PRs created stopped counting, and the star reminder's
  count froze. Now only the runtime writes activity history. The app reads what
  the runtime saved, and the PRs the app finds or creates are kept aside for the
  runtime to count. Turns that went unrecorded before this release are not
  recovered. (#767)
- While another process holds activity history (an older app, another runtime,
  a command), the runtime keeps its turns and PRs aside. It takes the lock
  within a second of that process quitting, without waiting for a tab to
  change, and then counts what it kept once, with each turn's whole working
  time. Stats keeps its counters current meanwhile and shows one notice naming
  the holder: "The TerminalX app (pid …)", "Another runtime (pid …)" or "A
  TerminalX command (pid …)". It no longer offers a Retry that cannot help;
  Retry stays for a read that failed. The log gets one line for the episode
  instead of one per tab status change, and PR discovery no longer reports a
  failure on every pass. (#767)
- Usage keeps updating after the background runtime is replaced (Restart
  now, Restart runtime, a restart after a crash, an update). The window kept
  whichever snapshot had the higher revision, a counter that starts again at 1
  in each new runtime, so it threw away every snapshot from the new one and
  went on showing the old runtime's last values as current while each refresh
  succeeded. Snapshots now name the runtime that sent them, and a new
  runtime's usage shows at once. A window not updated for 30 minutes, or past
  its reset, reads as last known in the status bar and the popover, and a
  Codex window past its reset reads as expired instead of "100% used · Resets
  in now". (#772)

### Development

- Update rustls to 0.23.46 in the app and the background runtime. (#764)

## 0.2.23

### Offline dictation

- Add opt-in local transcription context, scoped dictionary spellings,
  replacements and snippets, conservative cleanup and learned corrections.
  Settings → Transcription includes import/export, sensitive-tab exclusions,
  language hints and a microphone test showing raw/final text and bias terms.
  Whisper and Apple receive vocabulary hints; other models use deterministic
  replacements. Apple refuses network fallback when on-device recognition is
  unavailable. Dictation event logs retain lengths rather than spoken text.
  Add an explicit-audio evaluation harness and recording protocol; recognition
  improvement requires real-audio evidence. Add warmed paired/matrix scoring,
  raw versus final scores, observed-correction evaluation and context timing.
  Synthetic file-recognition results are kept separate from microphone acceptance.
  Record isolated guest settings validation and public-runtime Whisper telemetry,
  including quiet-speech failures that rule out a no-speech-only filter.
  Retain a reproducible independent detector experiment and its negative controls;
  its observed speech loss prevents adopting it as an automatic filter.
  Compare strict CPU/Metal decoding with pinned fixtures; both reproduce the
  noise failures, ruling out a backend switch as a remedy for those cases.
  Add a pinned independent Whisper comparison using identical reference weights
  to distinguish app-specific behavior from upstream recognition limitations.
  Retain full-precision comparison failures and paired detector normalization
  evidence with public speech controls; no experimental runtime is shipped.
  Validate a static public-GGML detector prototype against multilingual speech
  and environmental controls, preserving runtime-upgrade incompatibilities and
  failed prototype evidence instead of changing existing recognition output.
  Add an opt-in local-model noise guard using the verified native detector,
  explicit auxiliary-model download/delete controls and detector diagnostics.
  Detection preserves original recognition audio, keeps text on model errors,
  and supports cancellation; Apple retains its platform speech detection.
  Reject symlink and nonregular detector cache entries without blocking capture.
  Learn a single word correction even when surrounding capitalization or terminal
  punctuation also changes; case/punctuation-only edits still teach nothing. (#439)
- Dictating with a downloaded model that can stream, such as the recommended
  Parakeet Unified EN 0.6B, shows the words in the composer while you speak,
  as Built in does. Before, nothing appeared until you stopped. The words come
  about a second at a time, roughly two seconds behind you. Whether a model
  streams is the model's own answer, read from its weights. Stop finishes the
  stream rather than transcribing the whole recording again, so a long
  dictation settles sooner: after 30 seconds of speech, about 70 ms after Stop
  instead of 250 ms on an Apple Silicon Mac. Under ten seconds the two are
  about the same. The final text still goes through the dictionary, learned
  corrections and the noise guard, and words streamed for noise the guard
  rejects are taken back. Words you delete while they stream stay deleted.
  Models that cannot stream (Whisper, Canary) say "Listening. Words appear
  when you stop.", and each model's card in Settings → Transcription says
  which kind it is. A stream that will not start, or breaks part way, falls
  back to transcribing the recording at Stop, and the log says why. On the
  first dictation after launch or a model change, "Opening the microphone…"
  stays up for the moment the model takes to load (under a fifth of a second
  for Parakeet here); what you say meanwhile is kept. (#754)

### Issue pipelines

- Answering the author of a pipeline at **Needs you** puts it back to
  **Working** at once, and the Issues list chip changes with the session for
  GitHub and Linear issues alike. Before, it kept saying **Needs you** until
  the author's turn ended, often for minutes. This applies to stops the author
  can act on: the work not done, failed checks, a pull request that could not
  be opened, a turn that stopped short, and conflicts with the base branch.
  Sending a message, answering a question or a permission request, or typing
  into the agent's own terminal all count, and so does a message that was
  queued behind the turn. If the turn still isn't done, the pipeline goes back
  to **Needs you**. A required review, a closed pull request and other stops
  that wait on someone else stay at **Needs you** until they are checked again.
  (#725)
- A conflict resolver that stops before committing its merge no longer leaves
  the checkout half merged. Every file the base brought in used to show as the
  branch's own uncommitted work: 23 files in Changes, and "23 uncommitted files
  would be lost" when removing the workspace, though 22 came unchanged from
  `main`. The resolver now commits the merge as soon as the conflicts are
  resolved and amends any fix its checks call for into that one commit. When
  its turn ends with nothing pushed, TerminalX aborts the unfinished merge it
  asked for, and says so in the record. A pull request merged or closed while
  the resolver works now ends the pipeline at once, and the resolver is told to
  stop. A merge is left as it is when a person interrupted the resolver or
  stopped the pipeline. (#736)
- A conflict resolver that ends its turn to wait for its own checks is no
  longer marked failed. On #733 the resolver had resolved and staged every
  file and was waiting for a 7-minute test run in the background when the
  pipeline recorded "The resolver ended without a status block." With the
  merge clean-up from #736 it would also have aborted that merge under the
  running tests. The pipeline now keeps the checkout reserved while the
  resolver's tab has work running, for up to 30 minutes, and takes the report
  from the turn that work wakes. Past that, the resolver is asked once for its
  report. A resolver that ends a turn without its report and with nothing
  running gets one reminder, as the author and reviewer do. Its merge is
  never aborted while its checks still run, and Stop hands the checkout over
  at once. Carrying a pipeline on from a failed resolution now checks the head
  against the current base first, and resolves again if it conflicts, instead
  of pushing a stale merge for review. (#753)
- Start the conflict resolver whenever GitHub says the pull request conflicts
  with its base or is behind it, even where the local merge check finds no
  conflict. With criss-crossed history (two merge bases) the local check came
  out clean while GitHub kept reporting a conflict, so the pipeline waited at
  **conflicts** for good and no resolver ever started. The resolver's merge
  leaves one merge base, so GitHub then agrees. (#748)

### Changes panel

- A merge left in progress in a local checkout is shown for what it is: what
  is being merged, and the uncommitted files split into unresolved conflicts,
  files changed here, and files exactly as Git merged them from the base.
  **Commit merge** (once nothing is conflicted) and **Abort merge** (after a
  confirmation) act on that merge only. The warning before removing a
  workspace counts only what changed while merging as lost. The Repo panel's
  **Commit** waits until conflicts are resolved, since it would otherwise
  commit the conflict markers. (#736)

### Sessions and tabs

- Open the session you click. A session with no tabs open was swapped for
  another session in the same folder that had tabs, a quick chat or another
  project's included, so it could not be opened, and neither could its history
  or its closed tabs. It now stays selected and shows its own page: its closed
  tabs, newest first, each with Reopen to resume that conversation in this
  session, plus New tab and Reopen closed tab. Opening a session no longer
  starts a shell in it by itself; opening a checkout from the command palette
  still does. (#721)
- Keep a row of tabs to real siblings: with a branch's sessions shown as tabs,
  a row holds the sessions of the same project and branch only, as the sidebar
  lists them, never a quick chat or another project's session that runs in the
  same folder. A session on that branch with no tab open has nothing in the
  row of tabs to click, so it keeps a sidebar row of its own under the
  branch's, and a browser page another session opened in the folder no longer
  hides its page until it is picked. (#721)
- Offer Undo when closing a session's last running tab. The notice says its
  agent stopped, and Undo reopens the tab on the same conversation. (#721)
- Archive conversations nobody has written in for a week (Settings → Agents:
  a day to a month, or never). Idle counts from the last message in any tab,
  not from when the session was made. A conversation stays while it is pinned
  or open, while a tab is working, waiting for you or holding a queued message,
  while its last reply is unread, while its worktree has uncommitted or
  unpushed work, and while its issue pipeline's pull request is open. A new
  message to an archived session, from the app, the CLI, a phone or an
  automation, brings it back. Archiving deletes nothing. (#718)
- Find archived conversations again. View → Show archived lists each
  project's archived conversations, and the chats', under an "Archived" fold,
  with Unarchive on each row; a project taken out of TerminalX comes back there
  with the conversations removing it archived. The command palette finds an
  archived conversation by its title and says it is archived. (#718)
- Select several conversations in the sidebar (⌘-click, Shift-click, or
  Select in a row's menu), then archive, unarchive or delete them together.
  (#718)
- Native Codex now covers a new cloud workspace's first session. With
  Settings → Experimental → Native Codex on, a workspace created with Codex
  and a first prompt opens its first tab as native Codex, and the prompt is
  sent once, as before. Before, only sessions and tabs started later in the
  workspace did; the first one opened in Codex's terminal. Ask every time,
  other agents and the switch off still start a terminal tab, and so does a
  workspace whose runtime or server predates this. (#745)
- Interrupt a Codex terminal tab right after changing its effort or permission
  mode. Codex restarts to take the change, and an Interrupt sent afterwards,
  from the desktop or a phone, let the running turn go on to its end. It now
  stops the turn, and Stop withdraws a prompt not yet entered, whether it was
  waiting for the restarted Codex to be ready, about to be typed or about to be
  submitted, so it is never typed into the new Codex. (#746)

### Chat

- Show a sent message at once. Pressing Send puts the message in the chat,
  marked as sending, and clears the composer for the next one; it is marked
  as sent once the runtime has it. A message that could not be sent goes back
  to the composer with the error, ahead of anything typed since, images and
  all. (#727)
- Keep long conversations quick. The chat is built on as events arrive instead
  of being rebuilt for each one, and only the turns in and near the view are
  drawn, so a message in a conversation of thousands of events appears as fast
  as in a short one. (#727)
- Never type a message into an agent's input box that already holds text. The
  app used to clear the box with Ctrl+U, which deletes only the row the cursor
  is on: when Claude Code had put a dropped prompt back in its box, the prompt
  lost its last wrapped row and the rest was sent with the next message glued
  to it. The app now reads the box from the agent's screen (Claude Code and
  Codex), and a message waits while the box holds something, saying so in the
  chat, until that text is sent or cleared in the terminal. (#722)
- Show a prompt Claude Code dropped before answering as not answered, with Send
  again, when it takes another prompt in its place; one sent again from its
  input box stays the one message. A message the agent received inside a longer
  prompt is shown once, as received, with what was sent behind it, and its
  queued bubble clears. (#722)
- Read the input box of an agent started by hand in a shell tab too, before
  typing into it; it had no check and no Ctrl+U, so a half-typed line or a
  prompt put back in the box went out glued to the next message. Every
  message waiting behind a full input box says so, not only the first. Stop
  withdraws a message still waiting on the box, marked as not sent with Send
  again, instead of typing it whenever the box next empties. A model or effort
  change made while the box holds text is refused with the reason rather than
  typed later. Queued messages the agent receives as one prompt all clear, and
  a message sent from the chat with a dropped prompt's words is shown as its
  own. A prompt an idle agent recorded shorter or edited is shown once, as
  changed, and a waiting note left behind when the app quit mid-wait is
  cleared on load. (#722)
- Cut more credentials from the redacted detail line that a refused sign-in or
  an agent that exits early shows in the chat: `key: value` and JSON forms,
  escaped JSON, every pair of a cookie, any `Authorization` scheme and a flag's
  secret-looking value, including one that runs on over lines. Errors such as
  `HTTP 401 Unauthorized:` and Codex's `Failed to refresh token:` stay
  readable. (#717)
- Show a native Codex reply as one message while it streams. Each piece Codex
  sent was recorded as a message of its own, so a real reply showed as dozens
  of fragments, each with its own time, and was saved that way. The reply now
  grows in place and is saved once, whole, with the time its first piece came;
  Codex's reasoning summary does the same. What streamed of a reply that never
  finished, because the turn was interrupted, failed or stopped, or the
  connection was lost, is kept as it was shown. (#644)
- Draw a streaming reply as it grows. The desktop chat showed the first piece
  of a streamed reply and then nothing new until the reply was complete, in
  local and cloud tabs alike, for every agent that streams previews (ACP
  agents, OpenCode and native Codex). Streaming thoughts, a tool call's input
  as it is written, and the end of a thought had the same problem. Each now
  redraws at the next frame. The phone shows replies once they are complete,
  as before. (#644)

### Cloud workspaces

- Show a compaction in a cloud workspace's agent tab as **Compacting
  context…** while it runs, then **Context compacted**. The tab said
  "Compaction status unknown" the whole time, even while connected. A tab
  counts as caught up once its live connection has replayed the workspace's
  saved history; while that connection is down or reconnecting, a compaction
  still shows as unknown, never as running or done. (#644)
- Say why a native Codex tab in a cloud workspace did not move to its terminal.
  The workspace's own reason (a turn still running, someone else driving the
  tab, no right to type in it) shows above the chat, with Dismiss, also when
  the composer already says why it is off. It used to say "The agent
  encountered an error", or nothing at all while someone else drove the tab.
  Local tabs are unchanged. (#644)
- A waiting native Codex tab no longer says to check the terminal, which it
  does not have until it moves there: it points to the conversation above, to
  send a message or stop the session. Its recovery banner for an expired
  permission request or an unconfirmed prompt no longer sends it there
  either. Tabs whose agent runs in a terminal are unchanged. (#644)
- Deliver a message sent from the command line, a phone or another member to a
  native Codex tab whose last turn failed, for example on a revoked sign-in.
  The workspace said it was sent, but the message sat in the queue for good:
  the tab was taken as busy while it showed the failure, and no turn was left
  to end and send it. It now goes straight in and clears the failure, as a
  message sent from the desktop does, and a message queued while that turn
  ran goes once it ends. ACP and OpenCode tabs get the same fix. A Claude Code
  or Codex terminal tab that is waiting still holds the message, since its
  CLI may be showing a prompt of its own. (#644)
- Let a native Codex tab work again once its sign-in is restored. Codex reads
  its sign-in only when it starts, so after a turn refused for a revoked login
  every later turn was refused as well, even after the login was granted
  again. Codex now stops after such a turn, and the tab keeps saying it is
  signed out. The next message starts Codex again on the same conversation
  with the sign-in in place then, and nothing is sent twice. This applies on a
  Mac too. (#644)
- Leave the workspace user's own `~/.codex` as it is. Checking the Codex version
  before a native Codex tab starts made Codex write temporary files there; the
  check now runs in the tab's own Codex home. (#644)
- Take an issue session in a cloud workspace through to its pull request,
  review and merge. The workspace never cloned its repository, because one
  folder was compared under two different paths, and an issue session in the
  repository folder got no pipeline, because that folder was never registered
  as a project. A GitHub refusal over the app installation's permissions or
  repository access now says that an organization admin must approve or review
  them on GitHub and refresh the installation in TerminalX Settings, and the
  request is not retried by itself. (#461)

### Mobile

- Show a compaction on the phone as on the desktop, in cloud workspace tabs
  and in tabs on a paired Mac: **Compacting context…** while it runs, then
  **Context compacted**, **Compaction stopped** or **Compaction status
  unknown**. Every compaction used to read "Context compacted", even while it
  ran or after the phone lost track of it. A compaction shows as running only
  once the phone has read the conversation to its end over a live connection.
  While disconnected, reconnecting or just back from the background, it shows
  as unknown. A stopped workspace's saved conversation never shows one as
  running. (#644)
- A native Codex tab's recovery card on the phone no longer says to check the
  terminal (an expired permission request, an unconfirmed prompt); it says
  what to do in the chat instead, as the desktop now does too. The Mac tells
  the phone which tabs run native Codex; an older Mac keeps the old wording.
  (#644)
- Open sessions on the phone again. The session screen crashed on load,
  because the terminal emulator it loads reads the browser's user agent and
  platform, which React Native does not have. (#726)
- Offer on the phone only what the Mac's background runtime can do. A Mac
  updated to a new app but still running an older runtime used to offer the
  Terminal view, session controls, new sessions and Mac settings, which that
  runtime then refused as "Unsupported paired-device owner operation.". The
  phone now reads what the runtime serves and shows or hides those features
  when the Mac switches runtimes, without a restart; a refusal that still
  happens says "TerminalX on your Mac needs updating or restarting to do
  this." (#730)

### Background sessions

- Never hold a send behind slow work. Merged-workspace cleanup, Settings →
  Storage (scanning, sizing and removal), workspace and session removal,
  `terminalx worktrees delete` and stopping an idle agent no longer hold the
  lock every send takes; each closes only the sessions it changes, and a send
  to any other tab goes through at once. Checking the worktree's tree before a
  prompt, which reads the whole checkout, now happens before the send waits
  for anything. A send to a session that is being removed or moved is refused
  with the reason, and one to an agent being stopped for sitting idle waits
  for that stop and starts it again. (#727)
- Time every send. Each tab's diagnostics note when Send was pressed, when the
  runtime received the send and how long it waited, when the agent took the
  prompt, and when the window showed it, so a slow send can be traced to the
  step that took the time. (#727)
- Keep the live connection up when a window falls behind. A terminal that
  cannot keep up is redrawn from its scrollback on its own, while the others
  in the window keep streaming. Events the window missed are read again,
  without reconnecting. Each window's terminal connection now carries terminal
  output only. Every lost connection is now logged: which connection, why, how
  long it was down and how many attempts it took to reconnect. The log is
  `desktop.log`, beside `runtime.log` in `~/Library/Logs`. (#716)
- Replace an older background runtime after an update. The runtime outlives the
  app, so an updated TerminalX went on using the runtime of the version before
  it. The app now replaces a runtime older than itself with its own, by itself,
  once nothing the runtime runs would be cut short: no agent mid-turn, prompt
  waiting to be delivered, agent started by hand, open terminal, command an
  agent left running or issue pipeline step, and none for 15 seconds. Until
  then every window says the runtime is older than the app, lists what it is
  waiting for, and offers **Restart now**. Agents pick up their conversation
  again when their tab next starts. A runtime of the app's version or newer is
  kept, so two builds sharing one home never replace each other's. (#730)

### Usage

- A refresh that says it succeeded now changes the usage it shows. The status
  line and the usage endpoint write a window's reset time differently (whole
  seconds against fractions that move between requests), so the endpoint's
  window was read as the previous one and dropped on every refresh, and old
  Claude (sometimes Codex) limits stayed up. Reset times within 60 seconds are
  now the same window, and a window the provider says has not started shows
  as 0% with no countdown. (#729)
- An endpoint window whose reset time is earlier than the one shown, but was
  still ahead when the request started, replaces it. It was refused as an
  earlier window until the shown reset time passed, up to a week for the 7-day
  window. A status line's earlier window is still refused. (#737)
- "Last refreshed" counts only an answer that replaced a window. When the
  provider answered and nothing changed, the card says "Checked … · no newer
  usage" and why each window was kept, including a reply that repeats a window
  that has just expired. A Codex refresh held back by its debounce says when it
  will fetch again, a tab started before an account was known says so in its
  own words, and every refresh is logged. (#729, #738)

### Command line

- `terminalx worktrees delete` no longer deletes sessions it never named. Without
  `--yes`, or with `--dry-run`, it lists every session it would delete, marking
  sessions of another project, quick chats and archived ones, with the tabs
  still running in them and the git state, and removes nothing. `--sessions
  ID,…` names the sessions you were shown: if the worktree holds any other set,
  nothing is removed and the sessions that differ are named, as in the desktop
  dialog. The result gives each deleted session's title and project, not only
  its id. `terminalx sessions list --worktree` lists what the delete would take,
  `worktrees list` gives each worktree's sessions, and `sessions list
  --project` now finds a session that names its project through a symlink.
  (#719)
- `terminalx sessions archive|unarchive SESSION...` run the app's own
  archive, so the sidebar updates at once. `sessions list` now lists what the
  sidebar does, and `sessions list --archived` the archived sessions. (#718)

### Development

- Update vite to 7.3.7, fflate to 0.8.3 and linkify-it to 5.0.2 in the app,
  the phone app and the shared portable package, and zod to 4.6.6 in the app
  and the phone app. (#762)

## 0.2.22

### Background sessions

- Reconnect to the background runtime automatically, with backoff and no attempt
  limit, instead of after three tries per window. Recovery no longer reloads
  windows: terminals re-attach in place from their retained output, and sessions,
  history and pipelines are read again without restarting agents or resending
  prompts. A hung runtime is now noticed, a restarted one is found again, and a
  window whose terminal output alone dropped recovers without affecting others.
  The notice stays quiet for short gaps and asks for action only when retrying
  cannot help or has not helped for minutes. (#643)
- Stop agents nobody is using. An agent the app started that has had nothing to
  do for an hour (Settings → Agents: 30 minutes to a day, or never) is stopped
  with its MCP servers, and its next message starts it again on the same
  conversation; a reply nobody has read stays unread. An agent keeps running
  while it is at work, waits for an answer, or waits on something it started:
  a command, monitor or agent it ran in the background and has not heard back
  from, a wakeup or cron job it scheduled, or a process one of its commands
  left running. So does one started by hand in a terminal.
  Agents in archived sessions, or whose workspace was removed, stop after 10
  idle minutes, and opening such a session, or a tab whose agent was stopped
  this way, no longer starts its agent. App resources can stop an idle agent,
  after asking. (#696)
- Set the conversations of removed workspaces apart from live work: each
  project, and the chat list, folds them under "Removed workspaces", which
  opens while it holds the open conversation. They stay readable and
  resumable. Finishing a clean-up whose worktree was already gone stops the
  agents of its sessions first. (#696)
- End the MCP servers Claude Code starts while TerminalX reads its slash
  commands and models. Each was left running under launchd; one Mac had thirty,
  about 1 GB. (#696)
- Merged workspaces of this repository are no longer kept for the CLI launcher
  the build leaves in `src-tauri/binaries`. (#696)
- A terminal that stops reading its input no longer locks up the background
  runtime, and with it TerminalX, until the Mac restarts. A write gives up after
  10 seconds, app commands that call the runtime run off the main thread with
  15-second timeouts, and a runtime that stops answering offers **Restart
  runtime**. The runtime keeps its log in
  `~/Library/Logs/com.terminalx.next/runtime.log`. (#678)

### Relay

- Poll the account service for pairing grants and revocations once every 30
  seconds while idle, over one kept-alive connection, instead of a new TLS
  connection every two seconds. Back off on failures, honour `Retry-After`, use
  a refreshed access token, and record failures in `relay-diagnostics.json`.
  Report this Mac as live only while its Relay control channel is still hearing
  from the cell, so a phone stops offering Pair for a Mac it cannot reach.
  Accept a cell's `account-pairing-changed` hint, which polls at once and then
  every two seconds for a minute. (#671)
- Notice a Relay control connection that died without a close, after a network
  change, a new address, a VPN change or sleep. Reconnect within 2 seconds of an
  address change or wake, or after 45 seconds of silence, instead of showing
  Connected until TerminalX restarts. Record each phone's Relay connection, and
  how far it got, in `relay-diagnostics.json`. Run paired-device calls to the
  local runtime off the workers Relay runs on, so a stalled runtime cannot stop
  Relay reconnecting. (#666)
- Keep Relay messages within the cell's 1 MiB limit, so long conversations load
  on mobile data. Transcript pages are sized to the connection, an oversized
  event is sent alone or shortened with a note, and larger messages, such as
  5 MB attachments, cross in fragments once both ends support it. A message that
  still cannot fit fails only its own request, and the connection stays up. (#679)

### Mobile

- Start sessions from the phone as the Mac's new-session view does: a project's
  session in a new worktree (named for the work) or on its checkout, or a quick
  chat, with the agent, model, effort, permission mode, title and first
  message. Codex sessions follow Settings → Experimental → Native Codex. A
  retry after a lost reply opens the first session instead of a second one.
  Projects reach the phone by an id, never their path. Read-only and revoked
  phones cannot start sessions.
- Settings → This Mac on the phone turns Native Codex on or off for the Mac's
  next Codex sessions; the Mac's own Settings follows it while open.
- Open a tab's terminal view on the phone, as on the desktop. The agent's own
  screen is emulated on the phone with the desktop's terminal (xterm.js) at the
  size the Mac draws it, so full-screen CLIs like Codex and Claude Code show as
  they do there. Type into it directly or send text whole, with Esc, Tab, Ctrl,
  arrow and Enter keys sent as the desktop sends them. While the phone types,
  desktop typing waits, and leaving the view gives it back. Opening the terminal
  starts the tab's agent if it is not running, and moves a native Codex tab to
  Codex's own terminal on the same conversation, as the desktop does. Shown only
  for Macs that support it.
- Switch to Sessions when tapping a connected machine on iPhone, preserving its
  active connection and session list. (#653)
- Sending a message or worktree note again after the connection dropped no
  longer gives the agent the prompt twice or adds the note twice. Each draft
  goes under one id, and a Mac that already has it answers as it did the first
  time, so the phone reports it sent and clears the box. Older Macs behave as
  before. (#675)
- Control a session from the phone as from the desktop: Stop and Interrupt a
  working agent; Retry safely, Resend last prompt, Continue here and Stop from
  the recovery banner; change the model, effort and permission mode with the
  desktop's choices, pending states and Bypass confirmation; and Continue in
  new session with a chosen agent, settings and context. A read-only phone sees
  the settings but cannot change them, and each control is checked against the
  phone's access on the Mac. Shown only for a Mac that offers them.
- Report each connection path's failure as it happens. A Relay refusal shows on
  the Sessions card while LAN addresses are still pending, and LAN addresses that
  have not answered get 3 more seconds once Relay has failed, not 15. Log
  cancelled attempts and Relay director errors, race the paths again when the
  phone changes network, and wait 1 second, rising, before reconnecting a
  connection that keeps dropping straight after connecting. (#666)
- Explain connection failures on the phone's conversation screen in plain words:
  **Reconnecting…**, which keeps the saved transcript, or **Your Mac isn't
  reachable**, with a Retry that reconnects at once. A failed send offers **Send
  again**. A transcript page that drops the connection twice over the same path
  is not requested again, and the Relay close code and reason are logged. (#674)

### Organizations

- Let organization owners delete non-personal organizations, including test
  organizations, with exact-name confirmation and guidance for remaining resources.
  Refresh membership and clear a deleted default selection without choosing a replacement.

### Terminal

- Release a tab's terminal view metadata when the tab is removed, and ignore
  late start or adoption replies from its previous lifetime. Archived tabs,
  retained conversation history and reattachment are unchanged. (#232)
- Cancel xterm's pending buffer compaction when a terminal is disposed,
  including buffers replaced by a reset, so a closed terminal's scrollback is
  not kept alive by the timer. (#232)
- Reuse one small canvas for terminal palette conversion instead of creating
  two surfaces per palette. (#232)
- Add an opt-in memory diagnostic to the terminal benchmark: weak inventories of
  xterm buffers, parsers, renderers and canvases, Tauri callback counts, and
  WebContent footprint in exact bytes. It reports typed-array spans without
  materializing their backing buffers. (#232)

### Chat

- Restart Claude Code tabs whose conversation the CLI never wrote (opened and
  never prompted, or a first prompt that never reached it) under the same id
  instead of resuming a conversation that does not exist, which exited at once.
  Send a Continue in New Session handoff again, ahead of the next prompt, when
  the CLI never took it. Offer any other prompt the agent never received with
  **Resend last prompt**, images included. Say why a CLI that exits as it
  starts went, from what it printed, with credentials and private paths cut
  out. (#663)
- Deliver Continue in New Session handoffs that the new agent left in its input.
  The Enter waits until the agent has shown the paste, and is written again up
  to twice. A handoff still in the input is offered as **Press Enter**, not
  reported as a failure. The dialog shows each delivery step, finishes about
  20 s after the last Enter instead of after 90 s, and turns a late delivery
  into success. (#662)
- Recognize completed Codex context compaction and preserve scoped compaction
  history and status across conversation changes. Add a default-off experimental
  owned-stdio connection for explicitly created new Codex sessions, with confirmed
  compaction start/completion events and retained interruption status. Existing
  PTY sessions keep their current behavior. (#644)
- Experimental Codex sessions continue after the app restarts, after Stop or
  after a lost connection: the next message resumes the same Codex thread, with
  nothing replayed, and **Retry safely** works for them. They accept Codex 0.164.0
  or newer instead of exactly 0.164.0. (#644)
- Change the model, effort or permission mode of an experimental Codex session
  instead of creating a new one. Model and effort apply from the next turn; a
  permission mode is taken between turns by resuming the thread under it. (#644)
- Opening the terminal view of an experimental Codex session moves it to Codex's
  own terminal interface on the same thread, instead of an empty terminal. The
  chat keeps its history without repeating it; the move is one-way and waits for
  a running turn to finish. (#644)
- Message an experimental Codex session from a paired phone or as a guest or host
  of a shared session, including `/compact` from the phone, instead of being
  refused as local-only. Each message is checked against its sender's access when
  it is delivered, as for other agents; one whose access ended is not sent. (#644)
- Continue in New Session can hand off to an experimental Codex session. Delivery
  is confirmed once Codex starts the handoff's turn. A handoff, or any prompt,
  that Codex never took because it failed or was stopped first is offered back
  with **Resend last prompt**, after a restart too, and is never sent again on
  its own. (#644)
- Add Settings → Experimental with a **Native Codex** switch, off by default. When
  it is on, new Codex sessions and tabs started from the app or the `terminalx`
  command line connect to Codex directly, for reliable compaction status. Sessions
  from issues, automations and Ask every time keep the terminal.
  A tab whose Codex is older than 0.164.0 when it first starts switches to the
  terminal and sends as usual, with no error. Existing sessions are unchanged. (#644)
- Native Codex in cloud workspaces: with the switch on, Codex sessions and tabs
  the app starts in an existing workspace connect to Codex directly too. Codex
  signs in with the workspace's credential and takes the creator's route and the
  workspace's variables, secrets, instructions and MCP servers, in a home of its
  own where no TerminalX hook runs; sign-in problems are reported as for other
  sessions, and the terminal view moves the tab as on a Mac. (#644)
- Add **Continue here** to the recovery banner and the Session closed bar. It
  sends "continue" in the same session, without stopping it, after a failure,
  a capacity error, a dropped connection, a sign-out or a usage limit that has
  reset. (#673)
- Recognise a revoked or expired Codex or Claude Code login. The turn ends as
  signed out with a redacted detail line, the tab offers **Sign in again**, and
  Agent logins shows Sign-in required. Cloud runtimes report the refused login
  and sync again, so Start agent works once you have signed in. (#683)
- Settings → Agents and the New Session form show whether each local agent is
  installed and signed in (Not installed, Installed · sign in required, Ready ·
  local login found, or Login not checked), with its version, path and the
  command that installs it or signs in. Create and Ask refuse to start only when
  the agent is known to be missing or signed out, and keep the draft and
  attachments; a check that cannot be read never blocks. (#715)
- A Codex tab that opens on Codex's sign-in menu is blocked with a **Sign in**
  banner that opens `codex login`, instead of having the first prompt typed into
  the menu and timing out as delivery unconfirmed; the next launch offers the
  prompt back. Claude Code's first-run screens keep their banner instead of
  setting the tab to Idle. (#715)
- Question-card options whose label contains a comma show as selected, and
  multi-select choices no longer overwrite one another. Options with the same
  label, and questions with the same text, no longer share a selection. (#708)

### Status bar

- Claude usage keeps refreshing when Claude Code's keychain login is large.
  The read no longer stalls until its deadline once the item outgrew the pipe
  buffer, as it did as MCP sign-ins accumulated, and then reported "OAuth
  credentials were not found". A failure now says whether the keychain read
  timed out, failed (with its exit code), or found no login, and Refresh
  retries a failed credential read at once instead of waiting out a backoff
  of up to four hours. A provider's Retry-After still holds it. (#664)

### Issue work status

- Refresh shared issue work when the account service changes its supported
  capabilities, and republish actual linked sessions after support returns.
  Explain when the account service has not reported support; shared activity
  still requires a supported backend. (#642)
- Name each Mac by its computer name (System Settings → General → About), so
  work on another of your Macs reads "You · on Studio" instead of
  "You · on This Mac". Macs that saved "This Mac" get their real name without
  renaming, and a name chosen earlier is kept. Settings → Account shows this
  Mac's name with a Rename button, with or without Relay. (#686)
- The work chip's hover card in the issues list holds its contents: long titles
  and branches end in … at its edge, it stays opaque in macOS glass mode, and it
  no longer dims rows for work that went quiet. (#714)

### Cloud workspaces

- Treat enabled cloud control as consent for routine cloud workspace starts,
  resumes and session launches without repeated native confirmations. Preserve
  destructive confirmations and security checks. (#658)
- Route new sessions to the selected, verified repository checkout and keep child
  checkout sessions visible. Require the runtime's `session-repository/1`
  capability; refuse unavailable or mismatched checkouts instead of using the
  blank workspace root. (#656)

### Issue pipelines

- Start a session from a GitHub or Linear issue with **Resolve conflicts
  automatically** and **Merge when green** on: from the Issues page, an issue
  picked in New Session, the command palette, and `terminalx sessions create
  --issue` without `--auto-merge` or `--no-auto-merge`. Each launch can still
  turn either off. Merge stays off where a person does the merge, where the
  pipeline is off or unavailable, and in a cloud workspace. A merge still needs
  the reviewed commit with its checks passed, and protected categories still
  hold it. Other sessions start with both off, as before. In a project's
  **Issue pipeline…** settings, each default is now **From issues**, **All
  sessions** or **Off**, and a project set to Off keeps its issue sessions off.
  A switch an older version saved as off whenever another setting was saved is
  read once as **From issues**; one an older version saves after that reads as
  Off. Continuing a session keeps its pipeline's switches as they are, and
  starting an issue again takes the switches its pipeline holds. (#700)
- When a pipeline's pull request is merged or closed, or the pipeline is
  stopped, stop the idle agents of its reviewer and conflict resolver (and,
  after a merge or close, its author), with the background commands and watches
  they left running. A reviewer or resolver still in a turn is told the pipeline
  ended and is stopped when that turn ends; an author in a turn is left alone.
  Conversations can be resumed. A reply that arrives after the end is noted on
  the issue page and ignored. (#689)
- A reviewer can answer that its own checks are still running instead of giving
  a verdict. TerminalX waits up to 20 minutes, then asks once for a verdict on
  what it has. (#689)
- Verdicts say whether the reviewer's checks passed, failed or did not run. The
  issue page and the pull request comment say so. Failed checks stop the
  pipeline for a person. A review by reading alone no longer merges a project
  without CI by itself. (#689)
- Removing a workspace stops leftover Rust builds and checks still working in
  it, such as a `cargo check` that outlived rust-analyzer, and lists any other
  process there by name. Programs detached on purpose (`screen`, `tmux`,
  `nohup`, tunnels) are never stopped. (#689)

### Issues

- Create and edit issues from a project whose `origin` still uses a renamed
  GitHub repository's old name. Writes go to the repository's current name; a
  write GitHub still redirects names the new repository and the
  `git remote set-url` command that updates the remote. (#710)

### Command line

- `terminalx wait` reports `permission` only when there is a request or question
  to answer. A failed agent is reported as `recovery` with its kind, and right
  after a send it waits for the new turn instead of returning the status from
  before it. (#677)

### Development

- Build the dev and test profiles without incremental caches and with line-table
  debug info only, so each checkout's `src-tauri/target` stays far smaller. Set
  `CARGO_PROFILE_DEV_DEBUG=2` for full debug info or `CARGO_INCREMENTAL=1` for
  incremental builds. (#697)
- Ignore the `rustc*` scratch folder a killed launcher build leaves in
  `src-tauri/binaries`, which stopped this repository's issue pipelines at
  "uncommitted changes". (#693)
- Keep three idle-agent tests and a store lock test from failing on a loaded
  machine, as they did on main's CI: they measured quiet before the pane's first
  draw or the tail's read, or retried a lock with no wait. A runtime test now
  expects App resources to stop an idle agent after asking, as #696 made it.

## 0.2.21

### Sessions and workspace

- Create sessions from a compact dialog with a combined agent menu, branch picker
  and searchable GitHub or Linear issues. Keep unsent prompts when the dialog
  closes, reuse an open branch or check out another branch in a new worktree,
  and name new worktrees from the prompt or issue. (#651)
- Add a Linux desktop in the Computer panel using Docker or Podman, with live
  viewing, manual control and agent computer tools. The container has no host
  mounts, its viewer listens on loopback, and Stop and Reset check ownership. (#651)
- Add a resizable terminal dock, per-turn changed files, branch renaming and
  clearer loading and signed-out states. Fix transcript-only task notifications
  leaving a conversation stuck on Working. (#651)

### Updates

- Check for updates shortly after launch and every four hours in release builds.
  Show an Update button and a dismissible notice with Update and relaunch. (#651)

### Permissions

- Preserve the session directory and supplied approval reason through live events
  and transcript replay. Prefer an explicit tool working directory, and explain
  when Ask every time caused the permission request. (#636)

### Terminal

- Cancel pending atlas warm-up when its final terminal owner is disposed, while
  preserving warm-up for remaining shared owners. Native memory acceptance
  remains unresolved. (#232)

### Chat

- Clarify the CLI guide to keep simple issue filing and context checks in the
  current conversation, with separate sessions reserved for authorized work. (#634)
- Show sending progress immediately and prevent repeat submissions while a message
  is pending. Preserve newer drafts and recalled text, and keep pending sends and
  errors visible across tab remounts and cloud reconnects. (#637)

- Keep issue confirmations compact and scrollable with visible decision controls
  and originating-session context. Background requests wait for explicit review
  without interrupting another conversation; human approval remains required. (#641)
- Show clear delivery progress when continuing in a new session, remove the submitted
  handoff draft, and preserve any edits made while the handoff is starting. (#635)

- Open a mobile machine’s sessions without restarting an active connection, and
  load its sessions automatically after reconnecting. (#633)

- Recover unavailable live connections automatically without restarting agents or
  resending prompts, while preserving unsent drafts and isolating unrelated window
  connection failures. (#643)

## 0.2.20

### Codex sessions and permissions

- Keep fresh and resumed Codex sessions isolated from the shared daemon so
  hooks use the current tab and runtime, fixing false tool-call refusals after
  restarting TerminalX. Accept unchanged approved tools with a supported hook
  reply, and explain when the session owner is unavailable instead of claiming
  the user declined. Explicit denials and human-only controls remain enforced. (#639)
- Check that the installed Codex supports `--no-daemon` before preparing or
  starting a session; 0.164.0 is verified. Unsupported versions receive an
  actionable upgrade message. Keep the capability check within its deadline,
  including subprocesses that retain output pipes after their parent exits. (#639)

### Documentation

- Add a fresh-VM Zeron comparison, narrated walkthrough and prioritized
  improvement backlog, with account-dependent features marked untested. (#640)

## 0.2.19

### Permissions

- Fix local sessions rejecting tool calls with “The user declined this action”
  when nobody declined them. Authenticated tool reports now leave the provider's
  own permission policy in charge; missing replies, stale launches and explicit
  denials remain blocked. (#632)
- Show the full command, working directory and approval reason in local and shared
  permission cards, including Codex commands. Preserve whitespace and long command
  suffixes, wrap long lines and keep approval buttons reachable in narrow and
  floating windows. (#632)

## 0.2.18

### Background sessions

- Keep local agents, queued follow-ups, pending permissions, terminals, pipelines
  and scheduled automations running after the desktop quits. Reopening reconnects
  to their actual state and retained history. Runtime loss, logout and reboot
  still report interrupted work honestly. (#467)
- Choose whether quitting keeps work running or stops it, with a saved preference
  and explicit Stop all and quit actions. The macOS menu-bar helper owns background
  notifications and confirms process-group exit before reporting work stopped.
  Disconnected resource views show unavailable state and discard stale actions. (#467)
- Preserve a single runtime across desktop replacement, with signed helper
  installation, authenticated attachments, bounded history replay and launch
  fencing. Sharing authorization lives with the owner; mobile connectivity,
  computer use, dictation and the built-in browser still require the desktop. (#467)
- Package the macOS CLI launcher as a native executable so its signature survives
  updater extraction while preserving arguments, streams and signal behavior. (#467)

### Agent sessions

- Keep macOS browser-use MCP helpers out of the Dock and app switcher while
  preserving screen detection and usable browser windows. (PRO-116)

### Chat

- Deliver queued messages through the provider's native interrupt without pasting
  them again. Keep repeated Send now clicks harmless, retain provider queue order,
  publish successful submission atomically with Enter, and show Codex continuations
  as working when an older interrupt hook arrives. Reconcile completion debt in
  record order and serialize managed transcript reads through application so
  concurrent readers cannot close a newer continuation or cancel its approval. (#627)

- Keep table Copy/Download menus readable and inside the window, and expand tables
  into a scrollable viewer above the conversation with keyboard focus restored on
  exit. Include Streamdown control styles and keep linked-code toolbars visible. (#624)

- Wrap long separators and unbroken plain text inside prompt, delivered and queued
  messages, including narrow chat and document layouts. Preserve original text,
  line breaks and selection while keeping code blocks horizontally scrollable. (#623)

### Session automation

- Allow continuing a merged pipeline's conversation with both automation switches
  off, including after workspace cleanup, without changing its completed history.
  Active and stopped pipelines still revoke explicitly disabled permissions.

- Carry both-off continuation choices to the backend, revoking existing merge
  and conflict-resolution permissions before handoff. Do not create a pipeline
  for an unautomated session with both switches off; refuse launch on lookup or
  handoff errors instead of retaining prior authorization silently.

- Group session automation controls accessibly and validate both launch switches,
  cleanup settings, and agent controls in WebKit without relaxing overflow,
  overlap, or narrow-pane wrapping checks. Keep tall issue launch settings and
  Start session reachable by scrolling them with the issue content.

- Preserve explicit merge and conflict-resolution launch choices when continuing
  local work or starting cloud issue sessions. Release a stopped resolver’s
  checkout reservation when its agent terminates.

- Add shared launch controls for automatic conflict resolution and merging
  after review and final-head checks, with project defaults and session controls.
  Branch sessions without an issue can now use the same pipeline without tracker
  updates. Conflict resolution waits for idle conversations, reserves the checkout,
  verifies one merge of pinned inputs, pushes without force, and requests a fresh
  independent review. Attempts are bounded and concurrent changes stop for a person.
- Allow a project check command to run under TerminalX on the final reviewed head.
  Explicit local-only policy still honors required hosted checks and repository
  rules. Cloud workspaces still require a desktop-authorized merge. Workspace
  removal continues to use the existing merged-cleanup policy and grace period.

### Workspace cleanup

- Make keeping conversations the default in workspace removal, using the existing
  settle flow and naming the project folder where agents resume. Keep original
  workspace provenance visible and separate from live checkouts in the sidebar. Require a separate
  permanent-deletion choice and explain provider resume files, recovery and recorded
  usage. Refuse unsupported cloud retention rather than silently deleting sessions;
  direct cloud users to the existing worktree cleanup flow. Document and regress
  the existing prompt-free, deduplicated historical accounting. (#464)

### Welcome

- Show a resting welcome screen when nothing is selected, with the app mark,
  build name, project/session actions and the current keyboard shortcuts.
  Share its layout with first-run open/clone/quick-start options and compact
  Issues and Skills empty detail panes. Explicit New session still opens the
  form; closing, archiving or deleting the selection returns to welcome.
  Cloud archival respects later navigation, and Reopen closed tab still works
  from welcome after closing the last tab, including Close all. Browser
  dictation checks explicitly enter New session from welcome. Narrow editor
  toolbar checks click clear of WebKit’s overlay scrollbar while retaining
  selection, keyboard and layout assertions. (#445)

### Issue pipelines

- Keep independent reviews in a named Reviewer tab in the issue session, reuse
  it for later rounds, and review changed heads again when the checkout is
  current and idle. Route author review/merge requests through the pipeline;
  `pipelines merge` preserves person-only, security and check gates. Keep shared
  cloud authors in work claims, and retain commit-specific local-check failures
  until the author reports those checks passing. (#568)

### Changes

- Retain session pull requests across follow-up branches and restarts, including
  PRs created or adopted by the issue pipeline and successful CLI creation
  recorded in session tool journals, including heredoc and Markdown PR bodies.
  Read cloud agent/pipeline associations and landed-work verification from the
  runtime, retaining each repository locator. Enforce workspace session visibility
  and retain cached history and transient branch results on older runtimes. Avoid importing another session’s checkout
  PRs and recognize squash/rebase-landed work. Refresh each saved PR by its
  repository identity, keep open PRs above history, and prevent older merged
  work from offering cleanup while follow-ups or unmerged work remain. (#463)

- Default workspace review to All changes against a displayed merge-base target,
  including committed, uncommitted and untracked files. Remember repository-specific
  scope and target choices, with Uncommitted and turn review available in the same
  panel; keep local and cloud diffs and unavailable states consistent. (#465)

### Stats & Usage

- Refresh usage for non-Git projects without blocking healthy locations, and
  show incomplete worktree discovery, saved refresh time, reporting scope, and
  omitted pricing explicitly. Read configured provider homes and Codex archives;
  reconcile whitespace, streamed copies, model switches and counter resets.
  Price individual requests, include Astra's published rates and Claude's
  one-hour cache writes, and retain recorded usage after transcript or worktree
  removal without keeping prompt contents. Zero-valued counter resets update
  the baseline; retained legacy records with unavailable pricing detail stay
  explicitly unpriced after cache migration. (#602)

### Automations

- Use the shared session launch controls for agent, model, effort and permissions,
  including refreshed model groups and notes. Automation choices stay separate
  from session preferences, retain Default effort and the unattended bypass
  warning, and flag unavailable saved models before saving. Agent discovery
  and model loading fill empty launch settings without clearing a draft. (#553)

### Chats

- Keep initiating text expandable beneath autonomous-turn status, treat unknown
  Claude prompt origins as reader messages, and separate scheduled work from
  unfinished bare slash commands without splitting running work. Preserve
  compaction summaries within their original turn. (#566)

- Order session lists by verified user and assistant message time, retaining
  pins and filters across local and cloud updates and restarts. Metadata
  edits no longer bump conversations; older logs are indexed in background
  batches without treating legacy import times as message times. Title backfill
  preserves message ordering when the app restarts. (#599)

- Keep completed Claude compaction idle instead of raising a false stall
  warning, including manual `/compact` queued behind a running turn. Record
  privacy-safe turn-opener labels in stall diagnostics while retaining warnings
  for real silent turns. (#523)

- Show compact local message times with full dates available by keyboard or
  tap, across local, cloud and mobile chats. Keep source timestamps through
  transcript imports and the first text-chunk time through streaming; omit
  missing or invalid historical times, including legacy records whose saved
  timestamp may be their import time. (#600)
- Hide Retry safely when a model or provider usage allowance is exhausted in
  session recovery, keeping reset information and alternative-model selection
  available. Transient failures still offer retry. (#601)

### Issues

- Signing out drains an active work-status publish before withdrawing this Mac’s
  claims, and prevents further publishing until a new sign-in, including one
  started while the previous logout request is still finishing. (#578)
- Count your known cloud issue authors immediately in work filters and duplicate-start
  warnings, deduplicate arriving account claims, and open an existing cloud author
  from the warning. Preserve live account evidence when deduplicating and keep
  removed authors excluded across pipeline refreshes, even before Issues opens.
  Bound pending-author grace by the actual start. Exclude reviewers and stale
  sessions. Verify signed-in claims and sign-out cleanup in the WebKit work-chip
  scenario. (#572)

- Keep cloud sessions openable when their first prompt fails, with the error
  in their transcript, and stop their issue pipeline and partial agent launch. (#577)
- Require completed workflow and check-suite evidence on the reviewed commit
  before an issue pipeline merges, including queued jobs and pending reruns.
  Missing or unreadable validation no longer passes after a fixed delay.
  Validation reads must agree on workflow attempts and child results, so a
  rerun cannot use an older optional failure to hide a new required failure.
  Repositories without CI must explicitly set `allowNoCi` in their project
  pipeline settings; reported validation and branch protection still apply. (#609)

- Pipeline rows omit only their own author from the work chip, keeping other
  sessions on this Mac and elsewhere visible for cloud and local pipelines. (#571)

- Offer a cloud repository’s Markdown issue templates in the new-issue form,
  read through your own GitHub CLI login without a local checkout. (#575)
- Pipeline reviewers no longer count as another session working on the issue,
  locally or in cloud workspaces, even after their pipeline history is trimmed.
  Existing local reviewer links are removed. New cloud connections read reviewer
  identities separately from the runtime’s limited pipeline list. (#570)
- A cloud issue that cannot start because an agent needs sign-in now offers
  **Open Agent logins** for the failed request’s organization, even if you
  switch projects while it starts. (#573)

### Computer use

- Screen Recording **Grant…** opens System Settings with the helper drag tile
  without also showing a macOS permission prompt. The permission remains
  attributed to TerminalX Computer Use Helper. (#569)

### Development

- Give the permission-probe identity regression more time to start its helper
  on loaded Macs, while keeping the app's five-second timeout and helper
  cleanup unchanged. (#579)
- Pipeline tests keep Claude trust configuration in their temporary home and
  verify the stand-in agent actually launched with the expected session ID. (#576)

### Editor

- Keep Preview / Source and neighbouring toolbar buttons readable in narrow
  editor panes, stepping down to labelled icons as space runs out. Shared
  segmented switches keep equal, content-sized options and aligned thumbs. (#482)

### Cloud runtime

- Public API follow-up messages target the existing eligible session tab instead
  of opening another tab, with unattended permission, sign-in and timeout checks.
  This ships through the separate headless runtime release and requires the
  account service's protocol-3 support. (PRO-40, #589)

### Command line

- Cloud session creation normalizes saved and explicit permission modes just
  like the session picker, so older spellings such as `default` no longer
  cause issue sessions to be refused by the workspace runtime. Unknown explicit
  modes are rejected instead of falling back to bypass permissions. (#574)

## 0.2.17

### Chats

- **Continue in New Session** is back in the title bar, to the right of
  Share, and opens the same continuation dialog as the workspace menu. It
  follows the selected chat and stays reachable in a narrow window. (#591)

### Organizations

- Organization setup now says when new machines are paused and offers
  **Allow new machines**. Allowing them moves setup on to Agent logins
  without needing **Check again**; the compute controls and setup steps
  update each other. (PRO-112)
- Owners and admins see **API keys and webhooks** on each organization's
  settings page. **Manage in the console** opens that organization's page
  in the system browser, without switching the active organization. Needs
  the account service's organization-console redirect. (PRO-40)

### Cloud workspaces

- Your own model access: in Settings → Organizations, each organization's
  page has **Your model access**, where any member can route Claude Code or
  Codex in the cloud workspaces they create through their own LLM gateway or
  model provider (with a credential they store) or through a credential
  helper they manage in the workspace, instead of the organization's login.
  Only what each CLI supports is offered, from the account service's
  versioned template catalog; the credential is entered in a native secure
  dialog, checked from this Mac against the endpoint's model list and never
  shown again. The workspace checks the route too: a helper route is labeled
  user managed until that check passes, a model the endpoint does not list
  is called out with the models it does, and the organization's login is
  never injected beside a route. A stored credential reaches only the
  member's own workspaces that nobody else drives, so those can't be shared
  with Can send until the workspace is restarted after delivery stops.
  **Switch back to the organization login** removes the route for new
  sessions; running sessions keep their launch credentials until restarted. Cursor's CLI supports neither, so it always uses
  the organization's login. Needs the account service's agent model routes
  (terminalx-saas, PRO-18). (PRO-18)
- A cloud session's agent tab shows **Needs sign-in** with a link to its
  organization's Agent logins when the launch has no login. The runtime
  checks the credentials the tab actually started with and refreshes the
  tab list when a sync changes that answer. (PRO-110)

### Command line

- `read`, `send` and `wait` can find a cloud session the CLI just created,
  before it has been opened in the app. They look up its tabs from the
  running workspace, or its saved checkpoints while stopped, without
  waking it; a launch still starting is reported as starting. (PRO-109)
- Cloud `stop` and `resume` report stopping/stopped or resuming/running
  instead of provisioning. They read the server's current state first and
  wait briefly for an opposite operation in progress, so a resume just
  after a stop can proceed. (PRO-113)

### Mobile companion

- Sharing explains when a workspace has received its creator's own model
  credential and cannot yet be shared with Can send. It offers view-only
  sharing or switching the agent's login and restarting the workspace.
  These source changes require a separately updated mobile app.

## 0.2.16

### Issues

- A session started from an issue in a cloud workspace is now carried on
  like one on this computer: a pull request that closes the issue, a review
  by a second session, the findings back to the author, more reviews up to
  the project's limit. The workspace's runtime does this itself, with no
  desktop attached, and is kept awake while it pushes or waits for checks
  (at most an hour for checks). It stops at *Ready to merge*: a cloud
  workspace never merges by itself. **Merge** on the issue page merges from
  this computer with your own `gh`, pinned to the reviewed commit, after
  reading GitHub again, and only a pull request in the project's own
  repository. The Issues view lists a cloud project's GitHub issues beside
  this computer's projects, the issue page shows the pipeline and its record,
  and shows the last one read while the workspace sleeps. A Linear issue
  works too: the workspace has no Linear key, so a desktop with one moves it
  to In Review when it sees the pull request open. The settings are under **Issue pipeline…** in the cloud
  project's menu; `terminalx sessions create --project cloud:… --issue`
  starts one from the command line. A runtime that predates this starts a
  plain session, and the page says so. (#433, #461)
- The Issues list says who already works on an issue, and where: "You · this
  Mac", "You · on *Studio*" for another of your machines, "You · in the
  cloud", and a teammate's name for someone in an organization that
  connected the repository. Hovering shows the session, branch, state and
  when it was last active; work fades after half an hour idle and is gone
  after a day. A filter hides issues someone works on, or shows only yours,
  and starting a session on a taken issue asks first (Start anyway, Open
  the existing session, Cancel). Sessions are linked to their issue from
  their branch name, the pull request they opened or their first prompt,
  and by hand with **Link to issue…**; **Unlink** and **Don't share this
  session** are in the session's menu. Only the issue, the session's title
  and branch, a coarse state and times are shared; Settings → Account turns
  sharing with the team off, and an organization's admins can turn it off
  for everyone on its page in Settings → Organizations, where they also name
  its Linear workspaces. Needs the account service's work-claims routes
  (terminalx-saas `raccoon/441-work-claims`); without them, or signed out,
  the list shows this Mac only. (#441)

### Chats and composer

- A new chat keeps its conversation title, taken from Claude Code's own
  title for it, until the agent creates a real branch; placeholder worktree
  names are no longer shown as the title. The header shows the whole
  branch's added and removed line counts and follows a branch switch. Tool
  groups show an error only when their last call failed. **Continue in New
  Session** moved into the workspace menu, and copy actions in menus use the
  native clipboard, which WebKit refused before. (#584)
- The row of tabs is its own row under the title bar, ended by its **+**,
  with the window's whole width; the title bar names the project and the
  branch, or the chat's title, with the branch's line counts, and keeps
  Share and the other actions at its right edge. Its pipeline and automation
  chips give way to their icons when it is tight, and under 360 px the title
  bar leaves its issue, work, pipeline and automation chips out, as the cloud
  header's chips are. (#584)
- The composer puts the permission mode in its options menu, the mic and
  options on the right, and one button that is **Send** or **Stop**, with
  concentric corner radii. **Latest** sits above the composer and is opaque.
  The usage popover is redesigned. (#584)

### Projects

- A project overview page: stats, contributors with their activity, pull
  requests, branches with ahead/behind counts, the latest commits, and
  actions to start a new chat or a new branch. Projects without chats are
  listed in the sidebar, and only the chevron folds a project, so clicking
  its name opens the overview. (#584)

### Cloud

- The compute provider key dialog names the organization by its name, with
  the id only as a fallback, and the provider by the name Settings shows,
  for example "Local Docker (development)". (PRO-111)

### Command line

- `terminalx` output goes through a writer that reports errors instead of
  panicking, so a reader that closes the pipe early (`| head`) ends the
  output, the command keeps its own exit status, and a release build no
  longer aborts or leaves a macOS crash report. (PRO-108)

## 0.2.15

### Issues

- Post a comment from an issue's detail pane. A comment box sits under the
  thread, with Write/Preview, dictation and `@` mentions of the people the
  assignee picker offers (GitHub inserts `@login`, Linear a profile link it
  turns into a real mention). **Comment** or ⌘/Ctrl+Enter posts; the comment
  shows in the thread as *Sending…* and becomes a normal comment when the
  provider answers. A failed post keeps the text in the thread with the
  reason, **Retry** and **Discard**, and a comment that did land is
  recognised on the re-read so it is never posted twice. Drafts and failed
  posts are kept per issue across switching issues and restarting the app.
  On an open GitHub issue, **Close with comment** posts and then closes; if
  the close fails after the comment went in, **Try closing again** only
  closes. (PRO-94, #542)
- The Issues list has filters and sorting: State, Assignee (anyone, me,
  unassigned or a person), Labels, the Linear team, and Sort, remembered per
  project and provider. They replace the "Assigned to me" toggle. GitHub
  reads the repository's own list with the website's filters, pull requests
  left out; Linear filters, sorts and searches on its side, so closed issues
  past the first page can be found. An edit made in the detail pane updates
  its row at once, and a row that no longer matches the filter stays, dimmed
  with the reason ("Now Closed", "No longer assigned to you"…), until a
  refresh that has the change; a list read older than an edit can't undo it.
  Keyboard, while the Issues view has the focus: Up/Down move through the
  list, `s` opens the status picker, `a` assignees, `l` labels, `c` the
  comment box, all listed in Settings → Shortcuts. (PRO-98, #544)
- **New issue** in the Issues toolbar, or **New issue…** in the command
  palette, creates a GitHub or Linear issue from the detail column: provider
  and target (the project's repository or a Linear team), title and
  description in the Markdown editor, assignees with **Assign to me**,
  labels, and status and priority on Linear. GitHub repositories' issue
  templates fill the description, and the title prefix and labels when
  those are still empty; an edited description is not replaced without
  asking. The new issue is selected and pinned at the top of the list until
  a read includes it, and its detail pane opens with **Start session**. The
  draft is kept per project and provider across Escape, opening another
  issue and restarting, with **Discard draft** to drop it; a failed create
  keeps everything and says why, and a create that timed out after
  succeeding finds the issue it made. ⌘/Ctrl+Enter creates; Enter and IME
  composition never do. The identifier in an issue's header is now a copy
  button. (PRO-99, #543)

### Organizations

- Agent logins are a setting of each organization. Settings → Organizations
  gives every organization you belong to its own page, opened with
  **Settings** on its row; the page names the organization it changes and
  holds its agent logins with its members, compute and other settings. An
  owner or admin sets or replaces another organization's agent logins there
  without switching the active one, and members see each organization's
  status read-only. Settings → Account links to the active organization's
  page instead of holding the section. (PRO-107)
- Organization setup has an **Agent logins** step right after the compute
  connection: Log in with Claude or an API key for Claude Code, Log in with
  ChatGPT or an API key for Codex, an API key for Cursor, or this Mac's
  sign-in lent. **Set up later** skips it, and setup completion then says
  which agents have no login, with the way to the organization's page.
- Every "sign in required" message opens the Agent logins of the
  workspace's own organization, not the active one's.

### Chat

- A turn Claude Code starts by itself — a `/loop` check or scheduled task, a
  background task reporting in, a message from another agent — is a turn in
  the chat: the tab shows the agent working, the turn opens with a line
  saying what started it ("Scheduled check", or the background task's own
  summary) and ends with its own "Worked for …". A message sent while it runs
  is queued behind it and lands after its output, where the terminal shows
  it; it used to be drawn above the output, as though that were its answer. A
  background task's `<task-notification>` is no longer taken for something
  you said. (#540)
- A message sent while the agent is working stays in the chat once the agent
  has taken it. Taken mid-turn, it is drawn as your message at the point the
  agent read it, in the app and on the phone, and a finished turn no longer
  folds it away with the tool calls; it used to vanish when the turn ended.
  **Send now** shows only on a message still waiting behind the running
  turn: the message it sends opens the turn it starts, the rest stay queued
  behind it, and one the agent has already taken is not sent again. (#551)

- A compaction's summary is folded, collapsed, under the **Context
  compacted** line instead of appearing as a huge message you sent. It
  opens no turn and stays out of the composer's history and the last-prompt
  text, including summaries older tab logs stored as prompts. (#524)
- Settings → General has an **Autocorrect** switch, off by default. Off
  leaves what you type exactly as typed in prompts, answers to an agent's
  questions and notes; on, your keyboard's spelling correction, smart quotes
  and dashes, and text replacements apply there as before. The setting
  applies live to every agent-facing field, the typed answer on a question
  card included. (#525)

### Sessions

- **Link to a project** in a chat's menu now opens a dialog before anything
  moves. It shows the project, lets you switch between a new worktree and the
  main checkout, and offers the same agent, model, effort and permission
  pickers as New Session, plus Focused or Full context. They start from the
  chat's own settings, effort included, and any provider can be picked. The
  chat is archived only once the new session has started. If it can't start,
  the chat stays put, the dialog says so, and **Retry Start** reuses the
  session already created. (#555)
- **Continue in New Session** gets the same pickers, starting from the source
  conversation's model, effort and permission mode instead of the last ones
  picked anywhere. Each starting value counts only while it is valid for the
  provider chosen; switching provider falls back to that provider's saved
  choices. (#552)
- New Session and issue starts share one permission picker with each mode's
  hint. Bypass permissions asks first, the same everywhere.

### Cloud workspaces

- Creating a cloud workspace and starting another agent inside one use the
  same launch-settings component as New Session: the cloud agent list,
  model, effort and permission mode, with bypass confirmed once. Effort
  stays valid when the model changes, which fixes the stale effort that
  could be sent before. (#554)

### Mobile companion

- A message sent to the agent from the phone shows once, as the prompt of
  the turn it starts, rather than also as a worktree note. **Send to agent**
  sends the text and its attachments in one request, so a send that fails
  leaves no note behind and a retry sends the message once. **Add worktree
  note** still adds a note and sends nothing to the agent. A note promoted
  to an agent is marked with the tab and message it became, and the phone
  leaves it out of that tab's conversation; the note-plus-prompt pairs saved
  by earlier phones are hidden too (#541).

These source changes require a separately updated mobile app.

## 0.2.14

Issues worked from inside the app: a comment thread, status, assignees,
labels, priority, title and description all editable from the issue detail
pane, and a `terminalx issues` command for agents whose every write is
confirmed first; the cloud sidebar's sections, filter and workspace menus
back in the chat-first sidebar; **Log in with ChatGPT** for Codex in Agent
logins; a tab bar without the session name, its actions pinned right; cloud
sessions that say what happened when a machine never checked in, a provider
is hidden, a workspace is deleted or access is removed; an agent CLI
installed after the fact that is found without a restart; and a phone that
notices a workspace someone else started or stopped.

### Issues

- An issue's comments are a thread in the detail pane, under the
  description: avatar, name, relative time with the exact time on hover,
  "· edited", and the body as Markdown. The most recent 30 are shown and
  **Show earlier comments (N)** uncovers older ones 30 at a time; past 2,000
  comments the oldest are counted and left on the website. **Refresh**
  re-reads the issue and the thread and keeps what is on screen until the
  answer arrives. Your own comments have a **…** menu: edit in place in a
  Write/Preview editor (⌘/Ctrl+Enter saves, Esc cancels, a refused edit
  keeps the draft) or delete after an inline confirmation. The comments
  reach the agent too: the issue prompt gains a **## Comments** section for
  both providers, newest first kept, capped at 12,000 characters with each
  comment clipped at 3,000. On Linear the pane shows the description alone,
  so the pasted comments no longer duplicate the thread. (#529, #534)
- Change an issue's status from the detail header. Linear offers the team's
  workflow states grouped by type in Linear's order, each with its colour
  dot and the current one checked; GitHub offers **Close as completed** and
  **Close as not planned** on an open issue and **Reopen** on a closed one,
  and the trigger reads "Closed as not planned" when the reason is known.
  The header and the list row change at once and the provider's answer
  replaces them; a refusal shows the provider's message and re-reads the
  issue. **Mod+Shift+S**, in a new Issues group in Settings → Shortcuts,
  opens the picker while the pane has focus. While a pipeline on a Linear
  issue has yet to move it to review the picker still works and says the
  pipeline may move the issue when its pull request opens; the pipeline now
  leaves alone an issue someone moved by hand past the review state. (#535)
- "Assigned to …" in the detail header is an assignee picker. On Linear it
  lists the team's members with avatars, **Assign to me** and **Unassign**,
  and a pick replaces the assignee. On GitHub it lists the repository's
  assignable users as checkboxes with **Assign to me** and **Clear**; each
  tick is one write, and past 10 the rest are greyed out with "An issue can
  have up to 10 assignees." Search matches names and logins, current
  assignees are listed first, and only people the provider offers can be
  picked, so **Assign to me** appears only when the provider would accept
  you. A refused write shows its message in the picker and re-reads the
  issue. The header shows every assignee as an avatar stack with all names
  on hover, list rows show the assignee avatars, and a row in **Assigned to
  me** that is assigned away stays until the next read, marked "No longer
  assigned to you". (#532)
- Edit an issue's labels, priority, title and description from the detail
  pane. Labels have a searchable picker with colour dots and multi-select
  that lists the repository's labels on GitHub and the team's on Linear in
  their groups, and sends the whole set once the picker closes. Priority
  (Linear only) offers No priority, Urgent, High, Medium and Low with
  Linear's icons. Click the title to edit it in place: Enter saves, Escape
  cancels. **Edit** on the description opens a Write/Preview Markdown editor
  with **Save** and **Cancel**; when the issue changed meanwhile and only a
  comment or label moved it, the save is retried once, and when the
  description itself changed nothing is written and the pane offers **Show
  their text**, **Copy theirs**, **Start again from theirs** and **Replace
  theirs with mine**. Labels, priority and title update on screen at once
  and roll back with the provider's message if the write fails. Linear rows
  show at once and read the whole issue in the background. (#531)
- GitHub and Linear issues are read and written through one contract.
  GitHub goes through `gh api` with your own login: every assignee is kept,
  a pull request's number is refused, assignees are changed so an issue
  never passes 10, and a label the repository does not have is refused
  instead of quietly created. Linear reads comments oldest first, offers
  labels from the team, its parent teams and the workspace with their
  groups, reads a stale picker id as invalid instead of "couldn't find that
  issue", checks a description for conflicts just before the write, and no
  longer pastes comments into the description; the agent's prompt for a
  Linear issue carries the newest 50 comments under the description, capped
  at about 12,000 characters with a link to the rest. Failures carry a fixed
  message per kind, so no token or provider reply can reach the screen.
  (#526, #533, #534)
- Agents running inside TerminalX read and update the issue they work on
  with the app's own credentials: `terminalx issues view` (with
  `--comments`), `comment`, `status`, `assign`, `label` and `create`, each
  with `--json`. `#123`, `PRO-42` and GitHub or Linear URLs all name an
  issue, and `--project` defaults to the calling session's project or the
  working directory. `--to STATE` must match exactly one state ignoring
  case, else the error lists the valid states; people and labels follow the
  same rule, never a guess. Every write is asked for in the same native
  question the cloud CLI uses, whoever runs the command: **Refuse** is the
  default, the question expires after 40 seconds, and it backs off after a
  refusal. (#528)

### Cloud sidebar

- Everything the cloud tree had is back in the chat-first sidebar, in its
  look. The organization header has **⋯** (refresh, **New section**, **New
  cloud workspace…**, **Hide organization**; also on right-click), **+**
  for **From repository…** and **New project…**, a running-slots chip, and
  Loading, failed and **Offline · last known HH:MM** lines each with
  **Retry**, plus **Switch** for an organization that is not live. Personal
  sections are folding rows inside the organization: create, rename (menu,
  F2 or double-click), move up and down, delete, and **Move to section** ▸
  on a project. A project's **⋯** has new session, pin, refresh, diagnostics
  and the workspace lifecycle (stop, resume, archive, unarchive, delete),
  one submenu per workspace when there are several; a project with several
  workspaces names each on its own row with its state ("Stopped",
  "Resuming", …) and its own **⋯**, and a lone workspace's state shows on
  the project row. Archived workspaces, the Unread / Needs you filter, the
  notice for a workspace deleted elsewhere, the "N organizations hidden"
  line and the session menu are back too. (#491)
- A running cloud session shows its Working mark in the sidebar, taken from
  the same reading the Dashboard and the filter use, and a stopped
  workspace's sessions are never marked Working. A workspace nobody has
  opened offers **Open to load sessions** to admins as it did to members,
  and once connected its sessions reach the sidebar, the Dashboard and
  Search. **+** on a cloud project no longer offers to create another
  workspace when one is Ready but its first prompt once failed, as long as
  an agent has run there since. After a relaunch the selected cloud session
  and its unsent draft come back. (#508)
- A workspace whose first prompt failed on a broken agent login no longer
  reads "Needs attention" for good: once a session with a tab exists there,
  or its runtime reports a turn or approval, the failure is history in the
  sidebar rows, the Dashboard, the workspace header and a project's
  only-workspace row. A workspace the server flags as needing attention
  still says so. (#505, #521)

### Cloud workspaces

- A create whose machine never checks in now says so: "The workspace's
  machine did not finish setting up in time, so it was deleted at the
  provider. Create the workspace again.", with **Create another** instead of
  Retry. Needs the matching terminalx-saas release, which gives up on the
  create and deletes the machine. (#489)
- Machine0 is hidden unless the server offers it: the new-workspace pickers
  never list it, provider and environment settings list it only while the
  organization is still connected to it so an admin can disconnect, and
  Compute settings show its row only while a policy already limits it.
  Existing Machine0 workspaces still list, open and delete. A provider the
  server hides reads "This provider isn't offered right now. Choose another
  provider." on a create, and settings say a saved connection can still be
  disconnected, instead of an unavailable error or a retry for a create the
  server refused. The server half is in terminalx-saas. (#490, #494)
- A cloud workspace that refuses a new session shows the runtime's own
  reason, such as "Claude Code is not installed in this workspace", instead
  of "The workspace could not be created (unavailable)"; a refusal whose
  message is not text reads as its code. The missing agent CLI on Hetzner
  is fixed in terminalx-saas. (#492, #495)
- A workspace whose access was removed no longer reconnects forever from
  the workspace view: it shows "Your access to this workspace was removed."
  with **Back** and **Check again**, closes the connection and updates the
  sidebar row, and reopens only when the list grants a role again. (#504)
- A session open on a workspace that was deleted, here or elsewhere, shows
  "This cloud workspace was deleted" with **Back**, instead of "Loading the
  session…" under a "Development runtime" chip. The side panel says open
  previews ended with it and nothing reconnects. (#511)
- A local mirror cut off by a quit resumes after a relaunch: the app follows
  cloud connections from launch, with the sidebar hidden or Settings open
  too, instead of staying at "Mirror paused: the workspace is not
  connected" until the mirror is turned off and on. (#503)
- The Share dialog reads the organization's members again every time it
  opens, so someone removed from the organization is no longer offered. A
  share refused because the person left re-reads the shares and members,
  drops their stale row and clears the **Add person** picker. (#506)
- The organization list is read again about every minute while the window
  is visible and someone is signed in, and when a hidden window is shown
  again, so being added back to an organization shows within a minute
  instead of on the next focus or token rotation. (#518)

### Agent logins and CLIs

- Settings → Account → Agent logins offers Codex the same ways to connect
  as Claude Code. **Log in with ChatGPT** runs Codex's own device-code login
  in a private throwaway home, so neither `~/.codex` nor an `OPENAI_API_KEY`
  reaches it. The dialog shows the one-time code large and copyable, with
  **Open the ChatGPT page and copy the code**, **Copy code**, a link to the
  page the CLI printed, a live status line, **Cancel** and **Get a new
  code** after an expiry. Once signed in, the credentials are uploaded to
  the account service, which alone holds and renews the refresh token, and
  the row shows the ChatGPT account. The code is never logged or sent to
  the account service, and the CLI is stopped on cancel or quit. (#483)
- **Lend this Mac's Codex sign-in** lends the access token, ID token and
  account id from `$CODEX_HOME/auth.json`, never the refresh token, with
  the same confirmation as the Claude Code lend. An API key kept there is
  refused (connect it as an API key), and a login Codex keeps in the
  Keychain shows as not found. A departed admin's Codex login says "log in
  with ChatGPT again". (#483)
- Quitting during a Codex login waits until the login CLI is gone before
  wiping its throwaway home, so the refresh token never survives a quit.
  (#509)
- A Claude Code or Codex installed while the app or a cloud runtime is
  running is found within seconds, without Settings' Re-check or a resume:
  a missing CLI is looked for again after two seconds instead of being
  believed missing for the life of the process. The runtime part needs a
  runtime release. (#496, #520)

### Tab bar and menus

- The session's name and branch are gone from the tab bar; both stay in the
  sidebar, and a tab's hover names its session when the workspace has
  several. **Share**, new chat, the chat/terminal switch and the side panel
  button sit at the right edge at every width, with the empty room between
  the **+** and the actions still dragging the window. (#477, #487)
- A menu or submenu that has to shift to fit stays 8 px inside the window's
  edges, so a tall workspace submenu no longer ends half a pixel past the
  bottom. (#522)

### Workspaces

- Deleting a workspace once its pull request merges now works for a workspace
  that has been built. SwiftPM's `.build` is known build output, and a
  repository can list its own regenerable ignored paths (generated code, a
  downloaded sidecar) in `.terminalx/cleanup` on its default branch; this
  repository lists `src-tauri/gen/schemas/` and its agent-browser sidecar. An ignored
  file nobody listed, such as `.env`, still keeps the workspace. A newly
  merged workspace that is kept says so in a notice with the full reason, and
  its row's **Why** shows that reason in full. (#476)

### Reliability

- An agent-browser call that passes input while a terminal or CLI is being
  started no longer hangs: the input goes through a file instead of a pipe
  whose write end a child spawned at the same moment could inherit. (#510)
- Debug builds no longer contact the production pairing relay; release
  builds are unchanged. (#493, #519)

### Mobile companion

- The phone notices a workspace someone else started or stopped: the
  workspace list is read every 15 seconds while a workspace screen or the
  Cloud list is open, so an open workspace goes Live within one read instead
  of staying on "Stopped. Showing the saved conversation; nothing is
  running." Nothing is read in the background. (#500, #507)
- The Sharing screen reads the organization's members afresh every time it
  opens, so someone removed from the organization is no longer offered, and
  a refused change for someone who left re-reads both lists and drops their
  row. (#501, #506)
- "No conversation yet" and "Not readable on this phone yet" are drawn
  upright instead of upside down. (#512, #515)

These source changes require a separately updated mobile app.

## 0.2.13

A chat-first sidebar with a flat chat list, folding projects and one title
bar; TerminalX's own icon set; prompt delivery that is confirmed instead of
doubted; the GitHub account a project pushes as; Screen Recording granted to
the computer-use helper itself; the Ports panel reachable from a cloud
session; the price before a workspace is created; sharing refusals that say
why; and a runtime that gives a participant nothing before its role is known.
The sidebar's cloud organizations are back as sections after Local, each
listing its cloud projects and their sessions.

### Sidebar and chats

- Start a chat without a project. **New chat** runs the agent in a Chats
  folder the app owns, in place, and never registers it as a project. Chats
  lead the sidebar as one row that folds to the latest chat. (#484)
- A second sidebar layout lists every chat flat, as a messenger does, with
  the project and branch as the subtitle and a drawn bot face per chat that
  moves while the chat is working. The project view stays the default. Both
  layouts share one title bar: hide, group by project, search and new chat.
  The workspace tree layout is gone, the sidebar can be dragged wider, and
  Skills and Usage moved from the sidebar into Settings. (#484)
- In the project view a project folds its branches away from its row, and
  a branch row offers a new session where the branch is checked out, or a
  new workspace branched from it when it is checked out nowhere. A chat's
  state sits at the end of its row, where a working chat shows three bars
  rising and falling in turn. (#484)
- A chat links itself to the folder its agent works in, read off each tool
  call, and registers the repository as a project when needed. A repository
  with no project files at its root that tracks nothing under the folder
  does not own the work, so a stray `git init` in a parent folder no longer
  files a chat under that folder. **Move to a project** starts the same
  agent in the project, in place or on a new worktree branch, hands it the
  chat, and archives the chat. (#484)
- The header leads with the GitHub mark, which names on hover the account
  the project pushes as, asked from inside the folder over SSH with the gh
  CLI's active account as the fallback, and reads project / branch. Project
  rows wear the picture of the repository's owner until a logo is chosen.
  (#484)
- A request Claude Code refuses on the plan's usage limit says which window
  ran out and when it resets, with a countdown, and offers another model,
  instead of a generic error with a retry that could only fail again.
  Attachments show when `TERMINALX_HOME` points at another data folder.
  (#484)

- The cloud organizations follow the local projects in both layouts, each
  a section named after it: a row per cloud project that folds to its
  sessions, a repository with several workspaces naming each workspace over
  its sessions, **+** on a project starting a session there, and the local
  projects labelled **Local** once an organization is listed. A cloud
  session is also started from the new chat screen's project picker or the
  command palette, which offers **New cloud workspace…** and **Go to cloud
  session…** too. (#486)
- Gone with the tree: the sidebar's unread and needs-you filter, archived
  cloud workspaces, personal sections and the in-sidebar tab rows. A cloud
  session's tabs are switched with the tab shortcuts. (#484)
- Beside the tabs, the branch crumb keeps its icon and about its first ten
  characters when the tabs press on it, instead of folding to nothing.
  (#485)

### Icons

- TerminalX has an icon set of its own: 747 glyphs on a 16-unit grid with
  one 1.25 stroke, covering every icon the app uses and every name in
  Cursor's icon picker, so a project can wear any of them. Brand marks come
  from Simple Icons; the few no open library carries get neutral stand-ins.
  (#484)

### Prompt delivery

- "Prompt delivery could not be confirmed" no longer appears for prompts
  that were taken. A prompt ending in an `@path` mention or a backslash is
  padded so the Enter sends it instead of picking a file or adding a line
  break, an Enter left unacknowledged for four seconds is written once more
  while the CLI is asking nothing, and image labels are matched the way
  Claude Code numbers them across the session. (#484)
- **Send now** on a message queued behind a running turn interrupts the turn
  and types the held text once the CLI reports the turn over. (#484)
- A prompt typed in the terminal after a slash command that never ended
  (`/help`, `/model`) counts its own "Worked for" time instead of the time
  since the command, and a composer prompt is no longer shown as queued
  behind a bare command. (#474)

### Cloud workspaces

- **Ports** is a tab in a cloud session's side panel, next to Changes, Repo,
  PR and Files, and **Ports and previews** in the New tab menu and the
  workspace menu opens it. The panel says "Looking for ports…" until the
  runtime first answers and reads the list every two seconds; connecting,
  reconnecting, restarting and update-needed each have their own text; a
  preview that closed with its connection is marked expired, struck through,
  with **Start again**. **Start preview** only forwards the port and shows
  its address: the browser opens only from **Open in browser**, and there is
  a **Copy** button. (#470)
- Search lists local and cloud project rows, each labelled with where it
  is. Personal sections for an organization's projects were also written,
  but the sidebar does not draw them in this release. (#469)
- Settings → Account opens on the provider the organization connected, and
  **New cloud workspace** shows the machine and its price first; only
  **Create workspace** under the price creates. (#473)
- A second person opening a cloud session sees "Loading the conversation…"
  instead of "Nothing here yet", the New tab hint for a driver reads as a
  sentence, and refused commands stay in a bar of their own instead of
  overlapping the transcript. (#471)
- A refused share change says why: can send is not available while the
  organization has an agent login that only owners and admins may use.
  People who always have access are not offered, and the desktop passes the
  server's reason through instead of reading it as unavailable. (#472, #479)
- A scheduled task paused for an approval nobody could give no longer offers
  **Resume**, and says why; it can still be deleted. (#468)
- The runtime refuses a participant everything until it knows the member
  list, instead of serving files, Git and terminal output in the window
  after a restart. The runtime part needs a runtime release. (#475, #478)

### Computer use

- The computer-use helper runs from a copy outside TerminalX.app, under
  Application Support, so macOS charges Screen Recording to the helper
  itself and not to TerminalX: the prompt names the helper, its row is the
  one consulted, and TerminalX needs no Screen Recording of its own. Only
  the helper the app shipped with may run: before every start, and again on
  its socket, the running code's signature is checked against the bundled
  helper's exact build, and a copy that differs is stopped before its first
  instruction. Reset re-registers the bundled helper, and the Grant window
  offers only the bundled helper to drag into System Settings. (#481)

### Mobile companion

These source changes require a separately updated mobile app.

- A conversation opens at its newest message, and the back button reads
  "Cloud". (#472)
- **Add someone** leaves out owners, admins, the workspace's creator and
  yourself, and a refused share says why. (#472)
- The connection banner follows your role: "No access" when the workspace
  is not shared with you, "Checking your access…" until the runtime knows,
  and Live only with a role. Nothing is asked of a runtime before the role
  is known. (#475, #478)

## 0.2.12

A browser-style tab strip in the title bar, workspaces that remove themselves
once their pull request is merged, issue pages that stay reachable after the
merge, Stop from a guest or the phone that interrupts instead of ending the
agent, and cloud mirror and agent login fixes.

### Tabs

- A session's tabs are a row in the title bar, as in a browser: one tab per
  agent, terminal and browser page, each with its icon, a shortened title
  and its state (working, waiting, an unread reply, exited). Click to
  switch, middle-click or the close button to close, and the "+" at the end
  of the row opens a new tab. Hover a tab, or move the keyboard focus to it,
  for its full title, its agent and its state. Settings → General has "Tabs
  in the title bar" to turn the row off and keep tabs in the sidebar only.
  (#438)
- The row is the workspace's: when several sessions share a worktree, all
  their tabs are in it, in one flat row, and opening a tab opens its session
  too. A tab of another workspace is never in it. (#438)
- A tab in the row is what runs in its terminal, as its sidebar row is: an
  agent's mark, name and state while one runs there, a terminal when none
  does, with the menu items that apply to what it is now. A terminal an
  agent is started in stays where you put it, with its pin, its mute and the
  name you gave it, and a name you give a tab is kept whatever comes to run
  in it. (#438)
- Tabs share the width and shrink evenly; when they no longer fit, the row
  scrolls and a menu at its end lists every tab by its full title. The
  session's name and its chips give way to the tabs in a narrow window, and
  the header's own buttons are never covered. Empty title bar still drags
  the window; a tab does not. (#438)
- Drag a tab to move it. The order is one order for the workspace, saved
  with the sessions: the sidebar, next and previous tab and the numbered
  shortcuts follow it, it survives a restart, and the CLI and a paired
  phone list a session's tabs in it. "Move tab left" and "Move tab right"
  do the same from the keyboard. (#438)
- New shortcuts, all remappable in Settings → Shortcuts: the main modifier
  and 1 to 8 switch to that tab, 9 to the last one, from the composer and
  from a terminal as well; move tab left and right; and reopen closed tab.
  (#438)
- Right-click a tab, in the row or in the sidebar, for everything that can
  be done to it: rename it, switch it between chat and terminal view,
  duplicate it, fork its conversation, open it in the floating window,
  reload or restart it, copy its title, folder, conversation id or address,
  pin it (pinned tabs stay at the left as an icon), mute its notifications,
  move it, act on its session, and open a new tab right after it. (#438)
- Close other tabs, tabs to the right, tabs to the left, idle tabs or all
  tabs from the same menu. Each says how many tabs it will close first, and
  names any with an agent working or waiting, a terminal in the middle of a
  command or a draft not sent, with the choice to close only the idle ones.
  Pinned tabs are left open unless you include them. (#438)
- A closed agent tab keeps its conversation, and "Reopen closed tab" brings
  the last closed tab back where it was: an agent with its conversation, a
  browser page at its address. (#438)
- Closing the last agent tab of a session no longer takes you off the
  terminal or page you were on, or opens a shell you did not ask for.
  (#438)

### Workspaces that go once their pull request is merged

- A new setting, off unless you turn it on: **Delete the workspace when its
  pull request is merged** (Settings → Storage). It has a default for every
  project, and each Git project and cloud workspace can answer for itself.
  When it is on and a workspace's pull request shows as merged, the worktree
  is removed with its local branch, and with its branch on the remote while
  that still points at the commit that was merged. Its conversations are
  kept, filed under the project as from a removed workspace; deleting them
  too is a separate switch, also off. (#432)
- Nothing is forced, and no work is lost. The workspace goes through the same
  checks and the same removal as the Delete workspace dialog and the worktree
  clean-up: one with uncommitted work, commits that are not merged, ignored
  local files other than build output, a Git operation in progress, a turn
  running or a terminal open stays, and its row in the sidebar says why
  ("kept: 2 uncommitted files"). Squash and rebase merges are recognised. A
  remote branch that has moved since the merge is kept, and that is said; a
  remote that cannot be reached leaves its branch and does not hold up the
  rest. An agent that sits idle at its prompt does not keep a workspace: it
  is stopped, as the dialog stops it. One you started by hand in a terminal
  does keep it, and so does a tab that is a terminal now. (#432)
- It waits first: 10 minutes by default (5 minutes to 1 hour), counted from
  when the merge is first seen and from the last thing done in the
  workspace's sessions. A notice says the workspace will go and offers
  **Keep workspace**; the row offers Keep too. After a removal a notice
  offers **Undo**, which puts back the worktree, its branch, the branch on
  the remote and the sessions that have not been used since. The grace
  period runs only while the app is running, so nothing goes the moment the
  app is opened again. A pull request merged in TerminalX, from the pull
  request panel or by an issue's pipeline, is seen at once. (#432)
- Every removal is recorded with its workspace, branch, commit and pull
  request, and listed in Settings → Storage with **Restore** for as long as
  its commit is still in the repository. (#432)
- It never applies to a project's main directory, a worktree TerminalX did
  not create, or a pull request that was closed without merging. For a cloud
  workspace it runs on the workspace's own runtime, only for a manager and
  only while the workspace is connected; a runtime from before this needs a
  restart to offer it (`workspace/2`). (#432)
- For a project the setting is on for, Settings also offers to turn on
  GitHub's own "Automatically delete head branches" when you administer the
  repository, which covers pull requests merged while TerminalX is closed.
  (#432)

### Issues

- An issue stays in the Issues view after its pull request is merged. The
  merge closes the issue and the list holds open ones only, so its page, with
  the record of every stage, verdict and merge, could no longer be reached in
  the app. Issues with a pipeline that the list does not hold are now shown
  below it, under **Pipelines on issues not listed above**, and the open
  issue's page says *Closed* once the merge has closed it. (#433)
- **Refresh** in the Issues view reads the open issue again too, and keeps
  its page as it is until the answer comes. (#433)

### Stop from a guest or the phone interrupts too

- A guest's Stop in a shared session no longer ends the host's agent and puts
  "Session closed" over the host's tab. It interrupts the running turn, as the
  host's own Stop does; if the agent does not answer, the same button becomes
  "Stop session" and ends the process. What guests queued behind the turn is
  kept and goes out when the interrupted turn has ended. (#427)
- A guest's Steer no longer stops the host's agent and starts it again. The
  turn is interrupted and the steering prompt is the next message, to the
  same process, ahead of anything already waiting.
- A guest's queued follow-up is no longer dropped when its turn ends within a
  quarter of a second of that guest's last action.
- On the phone, Stop in a cloud workspace interrupts the running turn instead
  of ending the agent's process; pressed again while that turn is still
  running, it stops the session. A workspace on a runtime from before the
  interrupt keeps the old Stop.

### Cloud

- Local mirror: "Discard my changes" (and "Keep a copy, then discard") now
  puts the workspace's files back right away, and reads "Files synced" only
  once they are back. With an unchanged workspace it used to say "Files
  synced" at once and leave the discarded edits on disk until the workspace
  next changed. (#451)
- Settings → Account → Agent logins now flags a login whose configurer is no
  longer an owner or admin of the organization, and says that logging in
  again takes it over. A member sees, per agent, whether a login their
  workspaces can use is connected. The text about Disconnect matches what
  the service does: it reaches running workspaces too. A first prompt
  refused for lack of a login says which cases it can be and opens the
  desktop's Agent logins instead of pointing at the web console. (#450)

### Mobile companion

These source changes require a separately updated mobile app.

- The phone's Stop in a cloud workspace interrupts the running turn instead
  of ending the agent's process; pressed again on the same turn, it stops the
  session. (#427, #456)

## 0.2.11

Issue sessions that carry through a pull request, review and optional merge;
tabs that follow what runs in their terminal; Escape that interrupts instead
of killing the agent; dictation that respects edits; live clean-up progress;
scheduled tasks and an environment section for cloud workspaces; and cloud
terminal, login and mobile fixes.

### Issues

- A session started from a GitHub or Linear issue no longer stops at the
  code. When the agent reports the work done and its checks passing,
  TerminalX opens a pull request that closes the issue, has a second session
  that did not write the code review it, takes the findings back to the first
  session, and has the new commit reviewed again, up to three times. The
  issue's page shows the stage it is at, the open findings, and a record of
  every stage, verdict and merge with links to the sessions and the pull
  request. A Linear issue is moved to In Review when its pull request opens.
  (#433)
- It ends at *Ready to merge* unless **Merge automatically when the review is
  addressed** is on for the issue. With it on, TerminalX merges only at the
  exact commit the reviewer approved, with no finding of medium severity or
  higher open, its checks passed, no conflicts, and nothing in a category the
  project keeps for a person (database migrations, deploy configuration,
  anything the security pass flagged). Otherwise the page says *Ready to
  merge* or *Needs you*, and why. The merge uses your own `gh` credentials
  and never bypasses branch protection. (#433)
- Each project has its own settings under **Issue pipeline…** in its menu:
  whether the pipeline runs at all, what the switch starts at, whether a
  person always does the merge, the number of review rounds, the merge
  method, and what is always left for a person. (#433)
- `terminalx sessions create --issue <issue>` starts a session from an issue,
  and `terminalx pipelines` lists and steers the pipelines. (#433)
- With a session already on an issue, **Open session** and **Start session**
  no longer cover the worktree choice in a narrow window. (#433)

This covers workspaces on this computer. See
[docs/ISSUE-PIPELINE.md](docs/ISSUE-PIPELINE.md).

### Tabs follow their terminal

- A tab is now what runs in its terminal. Type `claude` or `codex` into a
  plain terminal and its sidebar row becomes that agent's tab, with its
  status and a chat that shows the conversation from its first turn. Exit
  the agent and the row is a terminal again. Start another agent there and
  the same tab is that agent's. The tab keeps its place, its selection and
  any name you gave it throughout. (#437)
- The same goes for a tab created as an agent tab: exiting its CLI from the
  terminal view leaves a shell in the same terminal, and the tab is a
  terminal until an agent is started in it. (#437)
- Exiting an agent is not an error. There is no "needs attention", no
  recovery banner and no "Resume safely"; a turn that was cut short is
  marked as interrupted, with one line saying so. (#437)
- A tab keeps every conversation it has held. The chat shows the current
  one; earlier ones are under **Conversations**, and a terminal's last
  conversation can be resumed in place with **Resume here**. Starting an
  agent by hand on a conversation the tab already holds (`claude --resume`,
  `claude -c`, `codex resume`) picks it up instead of opening a second copy.
  (#437)
- Sending from the chat types into an agent you started by hand, as it does
  for one the app started. What would need that agent restarted (its
  permission mode, and for Codex its model and effort) is disabled there and
  says why. (#437)
- Cursor and OpenCode started in a terminal are shown on the terminal's row
  by their mark; they have no chat. Cloud workspaces do not follow their
  terminals yet. See [docs/TABS-FOLLOW-TERMINAL.md](docs/TABS-FOLLOW-TERMINAL.md).
  (#437)

### Escape interrupts the agent instead of ending it

- Pressing Escape while an agent works no longer kills the agent and puts
  "Session closed … Resume safely" over the tab. Escape is the agent's own
  key. In the terminal view (local and cloud) it is typed into the agent's
  screen like every other key, so it also closes the agent's menus and leaves
  its modes; an Escape typed in any terminal is never taken by a shortcut. In
  the chat it interrupts the running turn: the turn shows as "Stopped", the
  agent's process stays, and the next message goes to it without a restart.
  With nothing running, Escape does nothing. Dialogs, menus, pickers and the
  editor still get the key first. (#427)
- Queued follow-ups survive Escape. Claude Code and Codex keep their own
  queue and, interrupted with a message queued, send it at once as the next
  turn; the chat now shows that as the queued message becoming the next
  prompt rather than drawing it twice. For agents with no queue of their own
  the app's is kept, and the next message starts when the interrupted turn
  has ended. A request the turn was waiting on (a permission or a question)
  is withdrawn with it, so nothing you were still deciding about runs.
- Stopping the session is now a separate, explicit action: "Stop session" in
  the terminal view and on the recovery banner, and "Stop the session" in
  Settings → Shortcuts, which has no keys until you give it some (never a bare
  Escape). The composer's Stop interrupts first; if the agent does not answer,
  the same button becomes "Stop session" and ends the process. Only that
  shows the "Session closed" banner.
- If you had moved "Stop the running turn" to other keys, they now interrupt
  (that is what stopping a turn does now), and Escape stays free if you had
  taken the action off it.
- Cloud tabs: Escape in the chat is sent to the runtime as a live interrupt
  (`session/3`), for whoever may stop the tab. A workspace whose runtime is
  older than this leaves the key alone until it is updated; its Stop works as
  before.
- The same holds for the agents that are driven without a terminal, checked
  against the real ones. On an OpenCode tab the first message no longer fails
  with "The connection was lost" (it was sent before OpenCode had started),
  the reply no longer begins with your own prompt, and a message queued
  behind a turn is no longer cut short the moment it starts.

### Dictation

- Text deleted from the composer while dictating stays deleted. Selecting
  dictated words and pressing Backspace or Delete, or cutting them, used to
  look as if nothing had happened: dictation wrote the words straight back,
  and went on doing so after the mic had closed. Whatever is typed, deleted,
  cut, pasted or undone in the composer now wins, with the mic toggled on or
  a key held to talk; dictation carries on from the caret with what is said
  next. (#428)
- A dictated message no longer comes back into the composer after it is
  sent. (#428)
- An edit made before the first words arrive is kept. With a local model,
  whose words all arrive when the mic closes, it used to be overwritten.
  (#428)
- When an utterance settles after an edit (a comma added, a word corrected),
  words already in the draft or already deleted are not added again, and no
  stray piece of a word is left behind. (#428)
- A composer stops following the recogniser once its own dictation has
  ended, so a later dictation in the other window (main or floating) cannot
  add its words to it as well. (#428)

### Cleaning up worktrees and leftovers

- Removing worktrees ("Clean up worktrees…") now shows how far it is. After
  the removal is confirmed the dialog has a progress bar and "N of M
  worktrees done", the space freed so far against what the review measured
  ("3.2 GB of about 11 GB", or "at least" when some sizes were never
  measured), the worktree being handled with its host and the step it is on
  (measuring, checking it again, removing, updating sessions), and each
  worktree's outcome as soon as it is known. On this computer the counter
  used to stay at "0 of N" until every worktree was done. When it finishes,
  the same view is the result. (#426)
- The dialog can be hidden while it runs, with Hide, Escape or the close
  button. The clean-up carries on and the app stays usable. A small indicator
  in the bottom-right corner then shows "Cleaning up 4 of 12" and the space
  freed, sits below any notices and above the composer so a message can still
  be written and sent, and opens the dialog again when it is clicked or
  reached with the keyboard. If the run finishes while hidden the indicator
  becomes its summary: one where everything was removed goes away by itself;
  one with anything skipped, failed or not known stays until it is dismissed
  or read. (#426)
- Only one clean-up runs at a time: "Clean up worktrees…" during a run opens
  that run instead of starting a new scan. Stop lets the worktree being
  removed finish and leaves the rest, reported as "Not attempted"; it never
  interrupts a removal half way. Hiding and stopping change nothing about
  what is removed: each worktree is still checked again on its own machine
  first, and git is never forced. (#426)
- A worktree whose size the review already measured is no longer measured a
  second time before it is removed. Its figure is then shown as "about";
  one that was never measured is still measured, and shown exactly. (#426)
- Deleting leftovers in Settings → Storage has the same treatment. It used
  to show only a spinner on "Scan again" for the whole deletion; it now says
  that everything is being checked again, then which leftover is being
  deleted, how many are done and what was freed. It carries on when Settings
  is left, with the same corner indicator leading back to Storage. (#426)
- Quitting while a clean-up or a deletion of leftovers is running now asks
  first: from the Quit menu item and ⌘Q, the tray's Quit and the main
  window's close button. Quitting from the Dock, logging out and shutting
  down cannot be asked about and end the app as before. (#426)

### Cloud workspaces

- Scheduled tasks. On a server that has them turned on, an organization's
  owners and admins find "Scheduled tasks…" in a cloud workspace's menu: a
  task wakes the workspace at set times and sends one prompt to an agent.
  The dialog shows what a task costs before it is saved (each run, a month,
  and the limit of 24 runs in 24 hours), how its last run went, and lets
  them pause, resume or delete it, or pause every task of the organization.
  A scheduled agent never starts in bypass permissions. (PRO-37)
- Settings → Account gains a **Cloud environment** section for the
  organization's provider template: the machine install script and each
  repository's setup, with revisions, a confirmed Build, the versions with
  their state, log, cancel, retry and roll back, and recipe results labelled
  as observed by TerminalX or reported by the agent. Members see the active
  version only. A save names the revision it started from, so a draft cannot
  overwrite someone else's save. (PRO-20, #442)
- **Configure with an agent…** in that section, for owners and admins on a
  server that offers recipes, asks first with the price and limits, starts a
  private preparation workspace with a fixed first prompt, verifies the
  agent's recipe itself in fresh clones (machine script, setup, lint, test,
  build and start), stops the machine, and shows the proposal to save as a
  recipe. It needs a server with preparation workspaces; without one the
  create is refused and nothing starts. (PRO-20, #446)
- A line typed into a cloud tab's terminal view just after a wake is no longer
  lost without a word. The runtime answers a tab's slash-command list from its
  own task so it no longer holds up the terminal, a cloud tab that is not on
  screen does not ask for the list, the view says "Connecting to the agent's
  terminal" while the attach is unanswered and tells you when a key was
  dropped, and a replaced attach no longer prints the history again. The
  runtime part needs a runtime release. (#449, #455)
- The provider connection in Settings loads once when it opens, not twice,
  so the controls no longer flash and a click in the gap is not lost. (#444)
- Agent logins: every native dialog says when it replaces the login stored
  for the agent, an open sign-in can choose Replace if someone else stores a
  login meanwhile, and logging in again no longer widens a login an admin had
  narrowed to managers; the dialogs say who the stored login reaches. (PRO-79,
  #429, #435)
- A command refused because the workspace is stopped is resent under the same
  command id once you agree to wake it, from the CLI and the phone. (PRO-89,
  #430)

### Mobile companion

These source changes require a separately updated mobile app.

- A cloud session comes back to Live after the app was in the background or
  the workspace was stopped and started, instead of staying on "waiting for
  the runtime". (#448, #454)
- The phone asks before waking a workspace for a command the server already
  holds, and resends a refused command under its original id. (PRO-89, #430)

## 0.2.10

Dialogs that keep their buttons in reach, and cloud workspaces that stay awake
through a silent turn and follow role changes.

### Dialogs with long lists

- A dialog can no longer grow past the window and take its buttons out of
  reach. Deleting many leftovers in Settings → Storage now asks in the app
  instead of in a system alert that listed every item and ran off the screen:
  the list scrolls on its own, each item shows its project and size, and
  Cancel and Delete stay in view. Cancel holds the focus, so Enter does not
  delete. What can be deleted, and the check made before each deletion, are
  unchanged. (#424)
- The worktree clean-up keeps its buttons in view the same way in short
  windows, in its list, its review and its results, and every other dialog
  now ends at the window's edge and scrolls if it is taller. (#424)

### Cloud workspaces

- A cloud turn that has been silent for five minutes is still shown as "Needs
  attention", but it no longer lets the workspace suspend underneath it. The
  turn keeps the workspace awake for up to an hour without agent events or
  terminal output; new output renews that hour. After an hour of silence the
  runtime reports the turn as inactive and the workspace may suspend under its
  idle policy; the agent is not killed and the turn is not marked complete.
  (#422)
- A connected user who changes role is counted correctly for idle suspension:
  a driver demoted to viewer stops holding the workspace awake, and a viewer
  promoted to driver starts holding it without reconnecting. Phones are still
  not counted, and revoking access or the first member list revalidates the
  connections already open. (#423)
- A line typed into a cloud agent tab's terminal view in the first seconds
  after a wake is no longer lost without a word. With another tab of the
  session left in chat, that tab asked the runtime for its slash commands on
  every connect; the runtime answered nothing else until the tab's CLI had
  answered (15 seconds when it never did), so the terminal was not attached
  yet while the view already read "Idle", and keys typed then were dropped.
  The runtime now answers the command list apart from everything else, a
  tab that is not on screen no longer asks for it, and while the terminal is
  still connecting the view says so, and says when something typed was not
  sent. Needs the next runtime release for the first part; the rest is in
  the desktop. (#449)
- Opening a cloud agent tab's terminal view no longer prints its history
  more than once when the view was left and shown again before the runtime
  had answered. (#449)

## 0.2.9

A start screen and floating quick chats, chat settings that follow the agent
CLI, link sharing for local sessions, bulk worktree clean-up, a renamed
computer-use helper, and mobile pairing and transcript fixes.

### Start and chat

- A first-run start screen offers Open local project, Open GitHub project and
  Quick start. Its dialogs fit a short window, and a failed clone leaves a
  tidy folder. (#405, #410)
- A floating chat window and quick chats that need no project. (#408)
- Chat prompts are submitted only after the CLI has read them, and
  unacknowledged prompts are flagged. The chat's model, reasoning effort and
  permission mode stay in step with the agent CLI. (#416, #418, #421)
- A failed tool in a running turn no longer raises "Needs attention", and
  Delete workspace appears in the chat once the session's pull request is
  merged. (#413, #414)
- The status bar's usage stays fresh, and the App resources popover is no
  longer transparent. (#380, #415)

### Sharing and organizations

- Share a local session with signed-in guests by link. (#402)
- Choose which organizations the sidebar shows. (#399)
- A local mirror belongs to the account that made it, an unreadable session
  removes nothing, and nothing syncs until the owner is confirmed. (#375)
- The phone and the CLI ask before waking a workspace, and a viewer or a
  phone no longer counts as attached. (#383)

### Worktrees

- Clean up safe worktrees in bulk across open local and cloud projects, and
  remove what earlier deletes left on disk, with sizes shown. (#322, #406)

### Computer use

- The computer-use helper has a new identity and name, "TerminalX Computer
  Use Helper". It serves only the app, never operates TerminalX's own
  windows, and the old helper's grant is removed at every launch. macOS asks
  for Accessibility and Screen Recording again for the new helper. (#382,
  #409, #412)

### Mobile companion

These source changes require a separately updated mobile app.

- A paired phone reconnects after the app restarts, and pairing works when
  the direct port is busy. (#381, #390)
- Transcripts load correctly, keep earlier history during catch-up, order
  unfinished turns, and scroll long histories smoothly. Markdown renders and
  chat links can be opened. (#389, #391, #392, #393, #394)

### Chat messages that reached the terminal but were not sent

- A message sent from chat is submitted only after the agent CLI has read it.
  The Enter used to follow the pasted text after a fixed pause; a CLI too busy
  to look at its input for that long could take both at once and leave the
  message sitting in its input. (macOS and Linux; Windows keeps the pause.)
  (#403)
- A message the agent has not acknowledged within 20 seconds is flagged as
  "delivery could not be confirmed" instead of showing as working for five
  minutes, and a follow-up queued behind a turn is flagged if the agent never
  takes it once that turn ends. The terminal redrawing is no longer taken as
  proof the message was accepted. Nothing is typed or submitted again on its
  own: the notice says to press Enter in the terminal if the message is still
  there. (#403)
- Each stage of a message's delivery (ready, text written, Enter written,
  accepted or unconfirmed) is recorded with its timing in the tab's
  diagnostics file. No message text, paths or commands are recorded. (#403)

### Model and effort

- The chat's model and effort pickers now always show what the agent is
  really running. A change made in the terminal — Claude Code's `/model`
  (with a name or through its picker) and `/effort`, or Codex's `/model`
  picker — shows in the chat straight away, and in the session header,
  sidebar and dashboard with it. (#404)
- A change made in the chat is shown as "Switching to …" until the agent
  confirms it. For Codex mid-turn that is when the turn ends; the chat no
  longer shows the new model while the old one is still answering. A change
  the agent refuses goes back to what is running, with the reason. (#404)
- A model or effort level TerminalX does not know is shown as the agent
  reported it instead of as the default, and a tab on the agent's own default
  shows which model that is. (#404)

### Permission mode

- The chat's permission picker now shows the mode the agent is really in. A
  mode cycled with Shift+Tab in Claude Code's terminal shows in the chat with
  the next prompt or tool call, and a preset chosen in Codex's `/permissions`
  shows straight away. (#417)
- A mode chosen in the chat while a turn is running is shown as "Switching to
  … after this turn" until the restart that applies it; the picker keeps
  showing the mode the running turn is under. (#417)
- A mode TerminalX has no entry for (Claude Code's `dontAsk`, an unusual
  Codex approval policy and sandbox) is shown as the agent reported it
  instead of as Bypass. (#417)
- A shared session still cannot be in Bypass: if the agent is switched to it
  in the terminal, the agent is restarted in the mode it was in and the chat
  says why. A session with a tab waiting to switch to Bypass cannot be
  shared. (#417)

### Delete workspace from the chat

- Once a worktree's pull request has merged, the chat offers **Delete
  workspace** next to Commit, Create PR and Run it. It appears when the merge
  is noticed, with no new turn, and opens the same removal dialog as every
  other way of removing a workspace; nothing is removed from the chat. It is
  not offered in a project's main directory, for a pull request that is open,
  closed or could not be checked, with uncommitted or unpushed work, or while
  an agent turn runs in the workspace. Cloud sessions have it too, for a
  manager of the workspace: the worktree is read and removed by its own
  runtime (`workspace/1`), so a stopped or older workspace does not offer it
  until it is restarted. (#411)

### Floating chat window and quick chats

- A floating chat window: a small TerminalX window for asking an agent
  something, or opening a terminal, without attaching or choosing a project.
  It opens from any app with a system-wide shortcut (⌥⇧Space by default,
  changeable or off in Settings → Shortcuts), from the tray icon, from the
  main window and with `terminalx floating show`. It stays on top when
  pinned, remembers its size and position, and hides on Escape. Hiding it
  stops nothing. (#395)
- Quick chats: sessions with no project. Each runs in a scratch folder of its
  own, with no worktree or branch, and has everything a project session has:
  chat and terminal view, new terminals and agent tabs, attachments,
  dictation, permissions, and Continue in New Session. They are listed under
  Quick chats in the sidebar, in the Agent Dashboard and in the command
  palette. (#395)
- Point a quick chat at any folder without making it a project, or move it
  into a project with its history. Idle quick chats are deleted after 30 days
  by default (Settings → General). (#395)
- `terminalx sessions create --quick` starts a quick chat, and
  `sessions list --quick` lists them. (#395)
- A session open in both windows stays the same in both: rename, pin, archive
  and tab changes, terminals and their names, permission and question cards.
  Only one window sends a desktop notification. (#395)
- Sessions can be renamed from their menu in the sidebar. (#395)

## 0.2.8

Cloud workspaces gain a full composer, port previews, a local file mirror and
a CLI. Terminals are faster and recover after sleep, workspace removal is
safer, and the mobile companion can open cloud workspaces.

### Cloud workspaces

- Switch a cloud agent tab between chat and terminal view. The composer in a
  cloud tab supports slash commands, @-mentions and images, and Send again
  keeps a message's images. (#255, #304, #308, #309, #321, #332)
- Preview a workspace's ports privately: a Ports panel in the workspace view
  and a local port forwarder on the desktop. (#330, #338, #340)
- Keep an opt-in local mirror of a workspace's files. Files are staged,
  verified and published, never over a local change, and the copy is removed
  with access. (#334, #335, #336, #360)
- Members can create cloud workspaces and manage the ones they created. A
  plain driver cannot exceed their role through slash commands or shells.
  (#273, #297, #342)
- Manage cloud workspaces from the `terminalx` CLI with the app's own role
  checks. (#284)
- The full-window cloud page is gone; its features live in the sidebar, with
  repository and running-slot chips. Every organization's workspaces load in
  one request. (#268, #271, #272, #277, #283)
- After a stop and wake, a person's own terminal comes back to them, the
  agent terminal can be typed into again, and the key that wakes a workspace
  is never typed into the agent. A stopped workspace says when it was last
  saved, and the Stop dialog names what resume brings back. (#299, #301,
  #320, #344, #362, #377)
- Notices for a full workspace disk and low memory name the real cause and
  fit the reader's role. (#305, #306, #319)
- Repositories are cloned at launch when a workspace has no Environment
  image, also without a first prompt. A canceled create stops Git, a failed
  clone says what failed, and a failed checkout is retried. (#300, #323,
  #331, #339)
- Connect, replace and disconnect agent logins from the desktop. The first
  prompt's agent is checked on create and reads "needs sign-in" instead of
  Working. Pause or allow new machines and re-check a provider key; Hetzner
  is named as a supported provider. (#279, #281, #292, #293, #303)
- Tear down an organization's cloud, choose how long an archive is kept and
  export from the dialog. Setup keeps one record per organization across
  profile switches and retries. (#282, #314, #315, #328)
- Cloud model pickers use the workspace runtime's models, and the cloud
  editor picks up a file changed before it began watching. (#357, #365)

### Sessions and agents

- Claude models come from the CLI, with pinned versions, and issue sessions
  allow choosing the model and reasoning effort. (#261, #263, #368)
- Filter the sidebar by Unread and Needs you, for local and cloud sessions.
  (#285)
- Customize keyboard shortcuts in Settings. (#253)
- Website links in chat open in the system browser by default, with a
  browser choice. (#351, #355)
- The CLI can name and rename sessions and worktrees, and a new session
  worktree starts from the freshly fetched default branch. (#356, #359)
- Chat no longer shows false slow-start and timeout warnings, continuation
  delivery is confirmed, turns closed by the watcher complete, and a message
  sent from the terminal view shows in the chat view. (#274, #348, #350,
  #361)
- Dashboard cards stay readable in crowded columns, and Stats & Usage
  recovers when activity ownership changes. (#349, #376)

### Terminals

- Terminal output travels over a raw channel per pane with flow control,
  memory is bounded, input stays responsive, and terminal and chat views
  recover after the app is suspended. (#248, #352, #370, #371)
- Dropping a file on a terminal types its path. (#259)

### Workspaces and worktrees

- Workspaces have one removal path, and deleting a session deletes only that
  session along with the agent's own data for it. The clean-and-merged check
  recognises squash and rebase merges, and every workspace row shows its
  state and size on disk. (#264, #307, #312, #316)
- A worktree removal that fails is shown, keeps the session and can be
  retried. (#260)

### Settings

- Settings is a gear at the end of the sidebar's account row and opens on
  Account; asking for it again goes to the section asked for. A canceled
  GitHub connect stays canceled. (#269, #270, #280, #286)
- TerminalX Dev has its own sign-in scheme, separate from the release app.
  (#298)

### Mobile companion

These source changes require a separately updated mobile app.

- Open cloud workspaces, reconnect to cloud agent sessions and share them
  with presence, notes and the driver lease. (#294, #295)
- A paired computer shows its real name, with rename, reconnect and remove
  in its menu. (#310, #318)
- Conversations open at the latest content, sync incrementally and page by
  size; a session looks continuous across a trip to the home screen, and a
  backgrounded phone neither connects nor posts. (#327, #329, #366, #367,
  #369)

## 0.2.7

Terminals are released when their tabs and sessions go away, a slow Keychain
call can no longer freeze the app, and small cloud UI findings are fixed.

### Terminals

- Closing an agent tab drops its terminal pane and scrollback instead of
  holding them until the session is deleted. A tab removed from the CLI or
  another client is released the same way. (#247)
- Deleting a session or workspace closes its shells in the window and the
  backend, and output that arrives after a pane is closed is dropped instead
  of starting a buffer nothing reads. Removing a session's worktree closes
  its shells. (#245)
- `terminalx status --json` reports terminal counters for the backend and the
  window, and a benchmark that runs in the real window measures throughput,
  typing echo and memory; see docs/TERMINAL-PERFORMANCE.md. No behaviour
  change for users. (#243)

### Accounts

- A slow or deadlocked Keychain call can no longer freeze the window. Every
  Keychain call goes through one gate, the account lock is never held across
  a Keychain or network call, workspace keys are read once per run and
  written only when they change, and cloud frames are queued off the main
  thread. (#246)

### Cloud UI

- Settings opens on General from the sidebar button instead of a blank page.
  Pending header chips such as "Resuming…" and "Starting…" carry an ellipsis.
  The mode picker hides its label rather than truncating it to a letter, the
  "Local" heading appears only over local projects, and a cloud session view
  stays on its tab when someone else adds a new one. (#251)

## 0.2.6

Cloud sessions stay connected after a workspace stops and restarts, and
organization role changes reach the app without a restart.

### Cloud sessions

- An open cloud session attaches to the workspace again after someone else
  stops and wakes it: the view reconnects, subscribes to sessions, tabs,
  terminals and the transcript again, and driver controls work on the new
  runtime. Looking at a workspace never wakes it. (#238)
- The session chip reads "Live" only while the transport is connected, shows
  "Stopping…" while a stop runs, then "Stopped", and "Reconnecting…" while a
  new attach is in progress. A turn that finished while the desktop was away
  no longer stays "Working". (#238)
- Stopping or archiving a workspace from the sidebar no longer closes a
  connection a session view still holds; the row reads Stopping at once. (#238)

### Organizations and sharing

- A demoted admin's role updates in the app: roles are re-read on launch, on
  focus, on refresh and whenever a cloud request is refused for lack of role.
  Menus, the "+" button and new-session actions follow the current role, and
  refusals explain that the role changed. (#239)
- The Members role select shows the saved role after a refused change, and
  the roster read is retried once after a transient failure. (#239)
- A member's empty organization explains that no cloud projects are shared
  yet. Workspaces that leave the list keep their last known names, new tabs
  are named by their agent until the first message, and narrow cloud session
  headers give way in a predictable order. (#239)

## 0.2.5

Cloud projects and agent sessions now live alongside local work in the desktop,
with workspace sharing, organization controls and runtime diagnostics.

### Cloud workspaces

- Create cloud workspaces from GitHub repositories and a first prompt, then
  browse projects, workspaces and agent sessions in the sidebar. Cloud sessions
  use the same conversation view, dashboard, notifications and keyboard
  navigation as local sessions. (#184, #191, #214, #215, #221, #224)
- Run agent tabs and interactive shell terminals in cloud workspaces. Browse,
  edit and search remote files, review Git changes, commit and create pull
  requests from the desktop. (#181, #185, #188, #190, #207, #211, #235)
- Share workspaces with organization members, see presence, exchange notes
  and hand over driver control. Sharing controls are available from the
  sidebar, with role and revocation states shown clearly. Revoked workspaces
  drop cached session rows, and member actions reflect current access. (#194, #234, #236)
- Manage organization members, invitations, GitHub repositories, compute
  limits, provider usage, workspace configuration, prompts, MCP and secrets
  in Account settings. (#179, #183, #184, #186)
- Archive and delete cloud workspaces with final checkpoints. Opening the app
  or dismissing a menu no longer wakes a stopped workspace, and running-limit
  errors explain what to change. (#193, #222, #229)
- Add administrator cloud diagnostics and redacted exports; improve runtime
  bootstrap, connection recovery, environment templates and agent first-run
  setup. (#177, #178, #192, #198, #201)

### Everyday fixes

- Recall earlier and later messages with Up/Down in the chat composer. (#231)
- Keep chat scrolling stable and prevent cloud content from pushing the app
  outside its window. Cloud terminals appear in the sidebar. (#174, #235)
- Avoid false stalled-session reports and keep a second TerminalX instance
  from disconnecting tabs in the first instance. (#226, #227)
- Clarify the Changes sidebar's scope and link to uncommitted files. (#175)
- Improve pairing QR readability and relay recovery. Companion source changes
  add guided scanning and agent conversation navigation; they require a
  separately updated mobile app. (#165, #171, #172, #173)

## 0.2.4

- Add recovery actions for stalled agent sessions. (#161)
- Name agent tabs from their first saved request, preserving custom names
  and giving existing unnamed conversations readable titles. (#159)
- Improve mobile conversation selection and access, with separate transcripts
  and drafts for each agent tab. These companion changes require an updated
  mobile app. (#159)
- Improve mobile reconnection across LAN and VPN changes by sharing multiple
  direct endpoints and the Mac's Bonjour address. Both desktop and companion
  need updating to use the new pairing offers. (#160)
- Restore the TerminalX Legacy icon across desktop and mobile, with a distinct
  orange D badge for development builds. (#157)
- Explain Claude Code's terminal diff sidebar and its `/diff` toggle in the
  Terminal view, including narrow panes. (#158)

## 0.2.3

- Choose whether website links open in the TerminalX browser or the system
  browser. Context-menu actions and ⇧⌘-click offer the alternate browser.
- Select the transcription microphone beside the composer mic, with the
  same saved preference available in Settings. Unavailable devices show the
  system-default fallback; selection is disabled during recording. (#137)
- Account settings support organization creation and selection, plus
  administrator provider onboarding with a native secure key dialog and
  explicit billing and organization-use consent. (#145)
- Clarify relay offline status and how relay pairing differs from local
  network pairing. (#146)
- Use `TERMINALX_HOME` as the canonical state-directory override, retaining
  `RACCOON_HOME` as a fallback for existing setups. (#150)
- Redact and aggregate workspace pull-request recovery errors.

## 0.2.2

Open ordinary folders as projects and follow chat links directly into the
workspace browser, editor or media viewer.

### Folder projects

- Open a folder without initializing Git. Agent sessions and terminals run
  in the selected directory, with files and editing available. Folder
  projects and their sessions survive restarts. (#136)
- Git-only actions are hidden for folder projects across workspace controls,
  issues, automations and the command palette. Existing Git projects retain
  their branch and worktree behavior. (#138)

### Chat links

- Web links open in the originating workspace browser. Text and Markdown
  files open in the editor, images in the media viewer, and other files and
  folders through native handlers. Relative paths, encoded filenames and
  line/column references keep their intended destination. (#139)
- Link context menus offer open, reveal and copy actions. Missing files,
  unsupported schemes and media failures display useful errors. (#140)

### Foundation and development

- Add the native Cloud Workspace provider client for authenticated provider
  discovery, setup, quotes, creation and lifecycle operations. Cloud
  Workspace setup and creation UI are still under development. (#141)
- Add an iOS Simulator helper and pairing/keychain troubleshooting notes.
  (#133)

## 0.2.1

Agents can now browse the web and operate desktop apps, conversations can
continue with a fresh Claude Code or Codex tab, and the file pane previews
images, audio and video. This release also improves usage reporting, editing
and everyday session controls.

### Browser and computer use

- A built-in browser with persistent profiles and an in-app browser pane.
  Agents can open and navigate tabs, inspect pages, click, fill forms, capture
  screenshots, read console and network activity, and evaluate JavaScript
  through the `terminalx` CLI. Browser runtime setup is in Settings. (#101)
- Desktop computer use through `terminalx computer`: discover apps and
  windows, read accessibility trees, capture screenshots, click, type, scroll,
  drag and set values. The bundled macOS helper owns the Accessibility and
  Screen Recording permissions, with grant and reset controls in Settings →
  General. The embedded computer-use guide teaches agents the commands. (#100)
- Linux AT-SPI and Windows UI Automation providers, platform prerequisite
  reporting, and Windows CLI launchers and control transport are included in
  the source. The downloadable installer for this release remains macOS on
  Apple Silicon; macOS computer use requires macOS 14 or later. (#117)

### Conversation continuation and attachments

- **Continue in New Session** opens a fresh Claude Code or Codex tab in the
  same workspace. Choose focused context or the full saved transcript while
  keeping the original conversation, branch and uncommitted files. Delivery
  feedback distinguishes launch failures from uncertain prompt delivery. (#109)
- Attach images to the first prompt of a new session using the same picker,
  paste and drag-and-drop controls as an existing conversation. (#95)
- Claude Code image prompts no longer appear twice in chat. (#91)
- The composer keeps a usable height after being hidden, switching views or
  waiting for fonts to load. (#90)
- Dictation preserves words spoken before a pause and appends the next
  utterance instead of replacing earlier text. (#72)

### Files and editing

- Open local images, audio and video from Files or Quick Open. Images support
  fit, actual size, zoom, dimensions and a transparency checkerboard; audio and
  video have native playback controls. Viewers are read-only, pause hidden
  playback and offer Reload when a file changes. Codec support depends on the
  system WebView. SVG and other text files remain editable. (#118)
- A styled editor Find/Replace bar, plus project-wide replace with previews,
  per-file and per-match exclusions, and support for open unsaved buffers.
  Use ⌘⇧F to search or ⌘⇧H to replace across the project. (#98)

### Usage and activity

- Stats & Usage shows its saved results immediately and refreshes in the
  background. Existing metrics remain visible and interactive during refresh;
  a failed refresh keeps the last successful snapshot and offers Retry. (#113)
- Lifetime agent activity is recorded independently of usage scans, survives
  workspace cleanup, and counts live work starts correctly. Pull request
  totals include discovered PRs.
- Claude's five-hour usage refreshes across reset boundaries, accepts changed
  live samples promptly, and interprets OAuth percentages correctly. Expired
  windows are marked stale while awaiting confirmation; manual refresh and
  retry feedback are available in usage details. (#119)
- The status bar shows account-level limits without Codex's per-model
  sub-limits or plan label. The Compact toggle now changes the presentation,
  and usage details show one row per agent. (#104, #105)
- The dashboard sidebar shows waiting, working and done totals. Claude Code
  uses the Anthropic starburst consistently across agent controls. (#114, #103)

### Workspace and interface fixes

- Deleting a workspace stops its agents and terminals and removes its sessions,
  transcripts and attachments. The confirmation shows the affected session
  count. Settling one session's worktree still preserves that session. (#89)
- Create shell terminals from the tab strip's **+** picker. (#88)
- New automations default to bypass permissions and retain the chosen mode
  when switching triggers, editing, pausing or running them. (#70)
- Sidebar hover actions no longer overlap project or workspace labels. (#94)
- Settings opens as a full page and returns to the previous view when closed.
  Its distinct Close button stays visible above scrolling content, including
  with transparent appearance enabled. (#86, #112)
- An optional **Enjoying TerminalX?** GitHub star reminder returns, with
  dismissal cooldowns and permanent suppression after a confirmed star. (#110)

### Distribution

- The macOS app, computer-use helper and DMG are signed with a Developer ID
  certificate. This release is not notarized. The signed updater archive is
  available through Settings → About → Check for updates.

## 0.2.0

TerminalX gets a phone, a command palette, automations, and an honest view
of what the agents are costing you.

### Companion app and accounts

- Optional TerminalX account sign-in from the sidebar or Settings → Account.
  Sign-in goes through the deployed console with PKCE and returns on
  `terminalx://auth/callback`; credentials live in the Keychain and every
  local workflow keeps working without an account.
- Pair a phone in Settings → Devices, over the relay or entirely on the LAN.
  Pairing is end-to-end encrypted and bound to this Mac's identity; unclaimed
  invites expire and superseded credentials are discarded.
- The companion sees this Mac's sessions and tabs, follows the transcript and
  terminal live, posts notes, promotes a note into a prompt, answers
  permission requests, and sends write-gated terminal input. The Mac stays the
  only copy of the session; the phone keeps a bounded cache and nothing is
  stored in the cloud. ([docs/MOBILE.md](docs/MOBILE.md),
  [docs/ACCOUNTS.md](docs/ACCOUNTS.md))
- Attachments travel with the message on both desktop and phone, and survive
  a failed send.

### Automations

- An Automations workspace: define an automation, run it from a GitHub
  issue, and watch each run land in its own worktree and session. Runs are
  persisted and listed in a full-screen table — trigger, status, timing,
  worktree, result or pull request.

### Navigation

- A global command palette (⌘K) for jumping to a session, opening a file,
  running an app command, or typing a task or workspace name straight in;
  it hands focus back to wherever you were.
- One sidebar for getting around: projects, workspaces, sessions, agent
  tabs and shell tabs sit in a single expandable tree, and Files is the one
  file browser. The separate workspace column and the ⌘⇧E explorer pane are
  gone; keyboard navigation, workspace provenance and terminal lifetimes are
  unchanged.
- Shell terminals are now tabs inside the session, alongside agent tabs,
  instead of a dock at the bottom. Terminal scrollback is retained within a
  bound so a freshly attached companion can replay recent output.
- Stats and Usage (⌘⇧U): a full-area view of local analytics — which
  agents ran, for how long, and what they used — plus Codex credit
  balances and reset times. Everything is computed on this Mac from its own
  transcripts.
- Agent icons are recognizable and accessible in every picker and tab.

### Workspaces and sessions

- Workspaces can be renamed.
- Delete is offered for clean, merged workspaces; sessions refresh after a
  worktree is removed and a deleted workspace's session provenance is kept.
- Projects stay focused when clicked, and the file tree no longer shows the
  previous project's files after a switch.
- New sessions default to the bypass permission mode.
- Codex tabs replay a fresh rollout after the session starts and no longer
  echo image prompts twice.

### Dictation

- The microphone and speech permission prompts are deferred until the first
  time dictation actually starts; opening the composer or Settings no longer
  touches either.

### Identity

- Settings is now a full page instead of a dialog. It replaces the workspace
  while open, and the back button returns to exactly the view that opened it.
- The app now ships as TerminalX while retaining the `com.terminalx.next`
  bundle identifier. It registers `terminalx://` and still recognizes
  `terminalx-next://` links in code for compatibility. Development builds use
  the separate TerminalX Dev identity and the existing "D" badge; the release
  keeps its badged icon too. The command-line tool and first-party skill now
  install as `terminalx` and `terminalx-cli`; `tnx` remains an alias.
- Claude tabs now run the real interactive CLI in a terminal, and the chat is a
  view of that one process: the transcript is read from the CLI's own session
  file, status and permission cards come from its hooks, and ⌘⇧T flips between
  chat and terminal without stopping anything or waiting for a turn to end.
  ([docs/PTY-FIRST.md](docs/PTY-FIRST.md))
- Codex tabs work the same way: the real `codex` TUI in the tab, its rollout
  read into the chat, and its hooks — installed in a Codex home TerminalX
  manages so your own `~/.codex` is never edited — carrying status and approvals, with
  "Ask every time" now asking about every tool rather than only the ones Codex
  would have stopped for.
- Claude Code and Codex are the agents TerminalX offers; Cursor and
  OpenCode are no longer listed in the pickers or in Settings → Agents.
  Sessions and tabs already running on them open and work exactly as before.
- New automations start in "Bypass permissions" whether they are created from
  Automations or from an issue label, and no longer inherit the mode last used
  for an interactive session. Switching the trigger between Schedule and
  GitHub issues keeps whatever mode is selected, and editing, pausing,
  re-enabling or running an automation never rewrites its saved mode. The
  editor shows what bypassing means for the chosen agent whenever that mode
  is selected; issue descriptions are still quoted as untrusted context.

## 0.1.0

First runnable build, assembled checkpoint by checkpoint.

- Sessions are git worktrees; each session holds tabs, and each tab is an agent conversation.
- Claude Code over stream-json, Codex over its app-server, Cursor over ACP, OpenCode over its local server.
- Streaming transcript with tool calls, diffs, permission cards and question cards; follow pin that never hides the composer.
- Composer with `@` file mentions, `/` slash commands, image drop and paste, queued follow-ups while a turn runs.
- Right panel: changes for the last turn or the whole session, repository status and history, pull requests through the GitHub CLI, and a file tree.
- Terminal dock (⌘J) with shells in the session's checkout that survive switching sessions.
- Editor tabs with a gutter against HEAD, save, and a banner when the file changes on disk; ⌘P quick open and ⌘⇧F project search.
- Notifications graded by attention: desktop banner, in-app notice, or just the tone; dock badge.
- A pixel raccoon that potters about an empty session and runs along the composer while an agent works.
- Worktree lifecycle: settle after a merge, fork a session, guarded delete.
- Themes (den, slate, moss, ember) with light and dark modes and window vibrancy.
- Terminal view for any agent tab (⌘⇧T): the same conversation in the agent's own CLI, and back again with the transcript caught up.
- Dictation from either composer — the new-session box and the one inside a session (⌘⇧D) — using the Mac's own on-device speech recognition; nothing is downloaded and audio never leaves the machine.
- Optional local transcription models (Parakeet, Nemotron, Canary, Whisper) downloaded on demand in Settings → Transcription, plus a microphone picker and mute-while-recording.
- File explorer beside the transcript (⌘⇧E) with Material file icons, git status badges, keyboard navigation and a right-click menu.
- Issues from GitHub and Linear (⌘I): browse, read, and start a session on one; the worktree is named after the issue and the header links back to it.
- Files open in an editor pane beside the chat with their own tabs; markdown renders as a preview with a Source toggle.
- Projects rail with mascots, colours and logos; workspaces (every checkout, including worktrees made outside the app) listed with their sessions; workspace delete guarded by pushed state and pull-request status.
- Agent dashboard (⌘⇧A): every session across every project in three columns — needs you, working, done — with the last thing said on each card, search, filters and keyboard navigation.
- Codex offers the models your account can actually run, read from the CLI itself rather than hard-coded; a session still on a retired model is moved to the current one and told so.
